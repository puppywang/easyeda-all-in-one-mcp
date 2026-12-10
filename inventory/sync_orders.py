#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
立创商城(LCSC) 订单 BOM 同步器 —— 新版 (2026 改版后)

旧 downloader.py 基于 order.szlcsc.com 的 HTML 列表 + 逐单 .xls 导出，页面改版后失效。
新方案直接调 JSON 接口 order-api.szlcsc.com/member/order/list，单接口内联完整 BOM：
  - 分页:  result.page = {currPage, pageRow, totalPage, totalRow}
  - 订单:  result.customerOrderList[] (orderCode / orderTime / orderStatus / deliverType / achieveDate ...)
  - 明细:  order.orderDetailVOList[] (productCode=LCSC / productModel=MPN / encapStandard=封装 /
            brandName / catalogName=分类 / productName=描述 / finalNumber=数量 / productPrice / breviaryImageUrl ...)

产出:
  orders_raw.json   原始订单(精简后),便于离线重建,不必每次重抓
  inventory.json    按 LCSC 编号聚合的"我拥有的器件"清单(含每件在哪些发货盒子/数量)
  boxes.json        按订单(=一次发货=一个盒子)分组的清单(装配时按盒找件)
  inventory.html    可搜索的库存页(画 PCB 选型 + 装配找盒,二合一)

用法:
  1) 浏览器(EditThisCookie)导出 szlcsc cookie 到 cookies.json
  2) python sync_orders.py            # 抓取+重建全部产出
  3) python sync_orders.py --reprocess  # 不抓取,仅用 orders_raw.json 重建产出(改输出格式时用)
"""
import json, os, sys, time, html, logging, argparse
logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")

BASE = "https://order-api.szlcsc.com/member/order/list"
UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36"
HEADERS = {"User-Agent": UA, "Accept": "application/json",
           "Referer": "https://member.szlcsc.com/", "Origin": "https://member.szlcsc.com"}
PAGE_SIZE = 50
HERE = os.path.dirname(os.path.abspath(__file__))

# 只保留有用的明细字段,丢掉巨大的 productVO/价格阶梯
ITEM_FIELDS = ["productCode", "productModel", "encapStandard", "brandName", "catalogName",
               "catalogId", "productName", "productDesc", "stockUnit", "finalNumber",
               "purchaseNumber", "productPrice", "productTotalMoney", "breviaryImageUrl",
               "placeOfOrigin", "gradeLevelName", "smtMaterialCode"]
ORDER_FIELDS = ["orderCode", "uuid", "orderTime", "orderStatus", "deliverType",
                "achieveDate", "isArrive", "onlineDefrayStatus"]

# orderStatus 取这些值的订单视为无效,不计入库存/盒子(canceled=已取消;实际下单成功的是 already_send)。
# 用黑名单而非白名单:这样将来出现"进行中/已支付待发货"等新状态时仍会被正常计入。
CANCELLED_STATUS = {"canceled"}


def load_cookies(path=None):
    path = path or os.path.join(HERE, "cookies.json")
    data = json.load(open(path, encoding="utf-8"))
    return {c["name"]: c["value"] for c in data}


def fetch_all_orders(cookies):
    """分页拉取全部订单(含内联 BOM),返回精简后的 order 列表。"""
    import requests  # The pure snapshot importer uses only the standard-library builders below.
    sess = requests.Session()
    sess.headers.update(HEADERS)
    sess.cookies.update(cookies)
    orders, page, total_page = [], 1, None
    while True:
        r = sess.get(BASE, params={"currentPage": page, "pageSize": PAGE_SIZE}, timeout=30)
        r.raise_for_status()
        j = r.json()
        if j.get("code") != 200:
            raise RuntimeError(f"API code={j.get('code')} msg={j.get('msg')} (cookie 失效?)")
        res = j["result"]
        pg = res.get("page", {})
        total_page = pg.get("totalPage", 1)
        total_row = pg.get("totalRow")
        lst = res.get("customerOrderList") or pg.get("dataList") or []
        for o in lst:
            slim = {k: o.get(k) for k in ORDER_FIELDS}
            slim["items"] = [{k: it.get(k) for k in ITEM_FIELDS} for it in (o.get("orderDetailVOList") or [])]
            orders.append(slim)
        logging.info(f"page {page}/{total_page} -> {len(lst)} orders (total {total_row})")
        if page >= total_page or not lst:
            break
        page += 1
        time.sleep(0.3)
    return orders


def build_inventory(orders):
    """按 LCSC 编号聚合: 每个件累计数量 + 记录来自哪些发货盒子。"""
    inv = {}
    for o in orders:
        box = {"order": o.get("orderCode"), "date": o.get("orderTime"),
               "status": o.get("orderStatus"), "deliver": o.get("deliverType")}
        for it in o["items"]:
            code = it.get("productCode")
            if not code:
                continue
            qty = int(it.get("finalNumber") or it.get("purchaseNumber") or 0)
            e = inv.get(code)
            if not e:
                e = inv[code] = {
                    "lcsc": code, "model": it.get("productModel") or "",
                    "category": it.get("catalogName") or "", "brand": it.get("brandName") or "",
                    "package": it.get("encapStandard") or "", "desc": it.get("productName") or "",
                    "unit": it.get("stockUnit") or "", "image": it.get("breviaryImageUrl") or "",
                    "total_qty": 0, "order_count": 0, "last_price": it.get("productPrice"),
                    "boxes": [],
                }
            e["total_qty"] += qty
            e["order_count"] += 1
            e["last_price"] = it.get("productPrice")
            e["boxes"].append({**box, "qty": qty, "price": it.get("productPrice")})
    # 按分类、再按 LCSC 排序
    return dict(sorted(inv.items(), key=lambda kv: (kv[1]["category"], kv[0])))


def build_boxes(orders):
    """按订单(=发货盒子)分组,装配时按盒找件。"""
    boxes = []
    for o in sorted(orders, key=lambda x: x.get("orderTime") or "", reverse=True):
        boxes.append({
            "order": o.get("orderCode"), "date": o.get("orderTime"),
            "status": o.get("orderStatus"), "deliver": o.get("deliverType"),
            "achieve": o.get("achieveDate"),
            "items": [{"lcsc": it.get("productCode"), "model": it.get("productModel"),
                       "category": it.get("catalogName"), "package": it.get("encapStandard"),
                       "qty": int(it.get("finalNumber") or 0), "desc": it.get("productName")}
                      for it in o["items"]],
        })
    return boxes


def render_html(inv, boxes, out_path):
    rows = []
    for e in inv.values():
        box_str = " ; ".join(f'{b["order"]}({(b["date"] or "")[:10]})×{b["qty"]}' for b in e["boxes"])
        if e["image"]:
            big = e["image"].replace("/breviary/", "/source/")  # source=高清原图(~10x大),仅 hover 时加载
            img = (f'<img class=thumb src="{html.escape(e["image"])}" '
                   f'data-zoom="{html.escape(big)}" loading="lazy">')
        else:
            img = ""
        rows.append(
            "<tr>"
            f'<td>{img}</td>'
            f'<td class=c><a href="https://so.szlcsc.com/global.html?k={html.escape(e["lcsc"])}" target=_blank rel=noopener title="在立创商城打开 {html.escape(e["lcsc"])}">{html.escape(e["lcsc"])}</a></td>'
            f'<td>{html.escape(e["model"])}</td>'
            f'<td>{html.escape(e["category"])}</td>'
            f'<td>{html.escape(e["package"])}</td>'
            f'<td>{html.escape(e["brand"])}</td>'
            f'<td class=q>{e["total_qty"]}</td>'
            f'<td>{html.escape(e["unit"])}</td>'
            f'<td class=box>{html.escape(box_str)}</td>'
            f'<td>{html.escape(e["desc"])}</td>'
            "</tr>"
        )
    total_kinds = len(inv)
    total_pcs = sum(e["total_qty"] for e in inv.values())
    doc = f"""<!doctype html><html lang=zh><head><meta charset=utf-8>
<title>立创库存 / LCSC Inventory</title>
<style>
 body{{font-family:-apple-system,Segoe UI,Microsoft YaHei,sans-serif;margin:12px;font-size:13px}}
 h1{{font-size:18px;margin:4px 0}} .sub{{color:#666;margin-bottom:8px}}
 #q{{width:380px;padding:7px 10px;font-size:14px;border:1px solid #bbb;border-radius:6px}}
 table{{border-collapse:collapse;width:100%;margin-top:8px}}
 th,td{{border:1px solid #e0e0e0;padding:4px 7px;text-align:left;vertical-align:top}}
 th{{background:#f4f6f8;position:sticky;top:0;cursor:pointer;white-space:nowrap}}
 tr:nth-child(even){{background:#fafbfc}}
 td.c{{font-family:Consolas,monospace;color:#0a58ca;font-weight:600;white-space:nowrap}}
 td.c a{{color:inherit;text-decoration:none}} td.c a:hover{{text-decoration:underline}}
 td.q{{text-align:right;font-weight:700;color:#198754}}
 td.box{{font-family:Consolas,monospace;font-size:11px;color:#555;max-width:320px}}
 img.thumb{{height:34px;cursor:zoom-in;border-radius:2px}}
 img.thumb:hover{{outline:2px solid #0a58ca}}
 #zoom{{position:fixed;display:none;z-index:1000;background:#fff;border:1px solid #999;border-radius:6px;padding:4px;box-shadow:0 6px 24px rgba(0,0,0,.35)}}
 #zoom img{{max-width:360px;max-height:360px;display:block;background:#fafafa;cursor:zoom-in}}
 .hide{{display:none}}
</style></head><body>
<h1>立创商城库存清单 <span class=sub>{total_kinds} 种 / {total_pcs} 件 · 按"发货盒子"标注存放位置</span></h1>
<input id=q placeholder="搜索 LCSC编号 / 型号 / 分类 / 封装 / 盒子号(SO..) ..." oninput="flt()">
<span class=sub id=cnt></span>
<table id=t><thead><tr>
<th>图</th><th onclick=srt(1)>LCSC</th><th onclick=srt(2)>型号 MPN</th><th onclick=srt(3)>分类</th>
<th onclick=srt(4)>封装</th><th onclick=srt(5)>品牌</th><th onclick=srt(6)>库存</th><th>单位</th>
<th>发货盒子 (SO号(日期)×数量)</th><th>描述</th>
</tr></thead><tbody>
{''.join(rows)}
</tbody></table>
<script>
const tb=document.getElementById('t').tBodies[0], all=[...tb.rows];
function flt(){{const v=document.getElementById('q').value.toUpperCase().split(/\\s+/).filter(Boolean);let n=0;
 for(const r of all){{const t=r.textContent.toUpperCase();const ok=v.every(w=>t.includes(w));r.classList.toggle('hide',!ok);if(ok)n++;}}
 document.getElementById('cnt').textContent=' 显示 '+n+' / '+all.length;}}
let sd=1;function srt(i){{sd=-sd;const num=(i==6);
 all.sort((a,b)=>{{let x=a.cells[i].textContent.trim(),y=b.cells[i].textContent.trim();
  if(num){{x=+x||0;y=+y||0;return (x-y)*sd;}} return x.localeCompare(y,'zh')*sd;}});
 all.forEach(r=>tb.appendChild(r));}}
flt();
// hover 放大: 缩略图用 breviary 小图, 悬停时才加载 source 高清图; 鼠标可移到大图上(不消失),点大图开原图
const zoom=document.createElement('div');zoom.id='zoom';const zimg=new Image();zoom.appendChild(zimg);document.body.appendChild(zoom);
let hideT=null;
function showZoom(t){{clearTimeout(hideT);if(zimg.getAttribute('src')!==t.dataset.zoom)zimg.src=t.dataset.zoom;const r=t.getBoundingClientRect();let top=Math.max(4,r.top-20);if(top+380>innerHeight)top=Math.max(4,innerHeight-384);zoom.style.top=top+'px';zoom.style.left=Math.min(r.right+6,innerWidth-372)+'px';zoom.style.display='block';}}
function hideSoon(){{clearTimeout(hideT);hideT=setTimeout(()=>{{zoom.style.display='none';}},250);}}
document.addEventListener('mouseover',e=>{{const t=e.target;if(t.tagName==='IMG'&&t.classList.contains('thumb')&&t.dataset.zoom)showZoom(t);}});
document.addEventListener('mouseout',e=>{{const t=e.target;if(t.tagName==='IMG'&&t.classList.contains('thumb'))hideSoon();}});
zoom.addEventListener('mouseenter',()=>clearTimeout(hideT));
zoom.addEventListener('mouseleave',hideSoon);
zoom.addEventListener('click',()=>{{if(zimg.src)open(zimg.src,'_blank','noopener');}});
</script></body></html>"""
    open(out_path, "w", encoding="utf-8").write(doc)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--reprocess", action="store_true", help="不抓取,仅用 orders_raw.json 重建产出")
    ap.add_argument("--data-dir", default=os.environ.get("LCSC_DATA_DIR") or HERE,
                    help="存放 cookies.json / orders_raw.json / inventory.json 的目录（可用 LCSC_DATA_DIR 覆盖）")
    args = ap.parse_args()

    data_dir = os.path.abspath(args.data_dir)
    os.makedirs(data_dir, exist_ok=True)
    raw_path = os.path.join(data_dir, "orders_raw.json")
    cookie_path = os.path.join(data_dir, "cookies.json")
    if args.reprocess:
        orders = json.load(open(raw_path, encoding="utf-8"))
        logging.info(f"reprocess: loaded {len(orders)} orders from {raw_path}")
    else:
        orders = fetch_all_orders(load_cookies(cookie_path))
        json.dump(orders, open(raw_path, "w", encoding="utf-8"), ensure_ascii=False, indent=1)
        logging.info(f"saved raw -> {raw_path} ({len(orders)} orders)")

    # 剔除已取消订单(不计入库存/盒子);orders_raw.json 仍保留全部原始订单作存档
    cancelled = [o for o in orders if o.get("orderStatus") in CANCELLED_STATUS]
    active = [o for o in orders if o.get("orderStatus") not in CANCELLED_STATUS]
    if cancelled:
        logging.info(f"排除 {len(cancelled)} 个已取消订单(不计入库存): "
                     + ", ".join(o.get("orderCode", "?") for o in cancelled))

    inv = build_inventory(active)
    boxes = build_boxes(active)
    json.dump(inv, open(os.path.join(data_dir, "inventory.json"), "w", encoding="utf-8"), ensure_ascii=False, indent=1)
    json.dump(boxes, open(os.path.join(data_dir, "boxes.json"), "w", encoding="utf-8"), ensure_ascii=False, indent=1)
    render_html(inv, boxes, os.path.join(data_dir, "inventory.html"))
    logging.info(f"DONE: {len(active)}/{len(orders)} 有效订单, {len(inv)} kinds, "
                 f"{sum(e['total_qty'] for e in inv.values())} pcs, "
                 f"{len(boxes)} boxes -> inventory.json / boxes.json / inventory.html")


if __name__ == "__main__":
    main()
