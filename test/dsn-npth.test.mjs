import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
const modulePath=fileURLToPath(new URL('../pcb-flow/dsn_prep.py',import.meta.url));
const prefix=String.raw`import importlib.util,json,math,sys,tempfile,contextlib,io
from pathlib import Path
spec=importlib.util.spec_from_file_location("dsn_prep_npth",sys.argv[1])
m=importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
# Actual USB5 (TYPE-C QCHT-143) oval slot as exported by EasyEDA Pro, closed, with duplicate vertices.
SLOT="12.8 -5.9 12.47 -8.75 11.53 -11.46 10 -13.88 7.98 -15.91 5.55 -17.43 2.85 -18.38 0 -18.7 0 -18.7 -0.02 -18.7 -2.86 -18.38 -5.56 -17.44 -7.99 -15.91 -10.01 -13.89 -11.53 -11.47 -12.48 -8.77 -12.8 -5.93 -12.8 -5.9 -12.8 5.91 -12.47 8.75 -11.53 11.46 -10 13.88 -7.98 15.91 -5.55 17.43 -2.85 18.38 0 18.7 0.02 18.7 2.87 18.38 5.57 17.44 7.99 15.91 10.01 13.89 11.53 11.47 12.48 8.77 12.8 5.93 12.8 5.91 12.8 -5.9"
def pts(s):
    v=[float(x) for x in s.split()]; return list(zip(v[0::2],v[1::2]))
def area(p):
    return sum(a[0]*b[1]-b[0]*a[1] for a,b in zip(p,p[1:]+p[:1]))
`;
function run(source){
  return execFileSync('python',['-I','-c',prefix+'\n'+source,modulePath],{
    encoding:'utf8',timeout:15000,
    env:{...process.env,OMP_NUM_THREADS:'1',OPENBLAS_NUM_THREADS:'1',MKL_NUM_THREADS:'1'}
  }).trim();
}
test('oval slot grows by at least the clearance and not much more, keeping its winding',()=>{
  assert.equal(run(String.raw`
src=pts(SLOT); out=pts(m.grow_polygon(SLOT,6.5))
assert out[0]==out[-1]
ring=out[:-1]
assert (area(ring)<0)==(area(src[:-1])<0)
for a,b in zip(ring,ring[1:]+ring[:1]):
    ex,ey=b[0]-a[0],b[1]-a[1]; L=math.hypot(ex,ey)
    if L==0: continue
    # distance of every source vertex from this edge's line, on the inside
    d=min(abs(ex*(p[1]-a[1])-ey*(p[0]-a[0]))/L for p in src)
    assert d>=6.5-1e-6, d
xs=[p[0] for p in ring]; ys=[p[1] for p in ring]
assert 12.8+6.5<=max(xs)<=12.8+6.5+0.2 and 18.7+6.5<=max(ys)<=18.7+6.5+0.2, (max(xs),max(ys))
print("ok")
`),'ok');
});
test('only unconnected multi-layer padstacks grow; circles keep the old +13 mil diameter',()=>{
  assert.equal(run(String.raw`
shape=lambda kind,body: '\n      '.join('(shape(%s %s %s))'%(kind,l,body) for l in ("TopLayer","BottomLayer"))
dsn=('(pcb "t" (structure (layer TopLayer (type signal)) (layer BottomLayer (type signal)) (rule(width 5)) (rule(clear 6)))'
     ' (library (image u1 (pin pslot 1 0 0) (pin phole 2 100 0) (pin pshell 3 200 0))'
     ' (padstack pslot\n      '+shape("polygon","0.1 "+SLOT)+'\n    )'
     ' (padstack phole\n      '+shape("circle","25.59 0 0")+'\n    )'
     ' (padstack pshell\n      '+shape("polygon","0.1 "+SLOT)+'\n    ))'
     ' (network (net "GND" (pins u1-3))))')
with tempfile.TemporaryDirectory() as td:
    p=Path(td); (p/"in.dsn").write_text(dsn,encoding="utf-8")
    (p/"fp.json").write_text(json.dumps({"net_rules":{"default":{"width":5,"clearance":6}}}),encoding="utf-8")
    log=io.StringIO()
    with contextlib.redirect_stdout(log): m.main(str(p/"in.dsn"),str(p/"out.dsn"),str(p/"fp.json"))
    t=(p/"out.dsn").read_text(encoding="utf-8")
assert "npth expanded: 2" in log.getvalue(), log.getvalue()
assert t.count("(shape(circle TopLayer 38.59 0 0))")==1
shell=t[t.index("(padstack pshell"):]
assert shell.count(SLOT)==2, "connected shell pad must stay unchanged"
slot=t[t.index("(padstack pslot"):t.index("(padstack phole")]
assert SLOT not in slot and slot.count("(shape(polygon ")==2
print("ok")
`),'ok');
});
