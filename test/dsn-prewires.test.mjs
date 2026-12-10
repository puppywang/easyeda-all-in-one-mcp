import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
const modulePath=fileURLToPath(new URL('../pcb-flow/dsn_prep.py',import.meta.url));
const prefix=String.raw`import importlib.util,json,sys,tempfile,os,contextlib,io
spec=importlib.util.spec_from_file_location("dsn_prep_prewires",sys.argv[1])
m=importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
DSN="""(pcb test
  (resolution mil 1000)
  (structure
    (layer TopLayer
      (type signal)
    )
    (layer BottomLayer
      (type signal)
    )
    (boundary (path pcb 0 0 0 3930 0 3930 2120 0 2120 0 0))
  )
  (library
    (padstack via0
      (shape(circle TopLayer 18))
      (shape(circle BottomLayer 18))
    )
  )
  (network
    (net VBUS_5V
      (pins u1-a1)
    )
    (net '$1N5348'
      (pins u1-a2)
    )
  )
  (wiring
    (wire(path TopLayer 10 1 1 2 2 )
      (net VBUS_5V)
      (type protect)
    )
  )
)
"""
BASE=dict(board_half_x=1965,board_half_y=1060,board_center_x=2290,board_center_y=-1380,dsn_offset_x=-325,dsn_offset_y=2440,
          net_rules={"default":{"width":5,"clearance":6.05}},dsn_planes="off")
def prep(extra):
    d=tempfile.mkdtemp()
    src,dst,sp=[os.path.join(d,n) for n in ("in.dsn","out.dsn","fp.json")]
    open(src,"w").write(DSN); json.dump({**BASE,**extra},open(sp,"w"))
    with contextlib.redirect_stdout(io.StringIO()):
        m.main(src,dst,sp)
    return open(dst).read()
`;
function run(source){
  return execFileSync('python',['-I','-c',prefix+'\n'+source,modulePath],{
    encoding:'utf8',timeout:15000,
    env:{...process.env,OMP_NUM_THREADS:'1',OPENBLAS_NUM_THREADS:'1',MKL_NUM_THREADS:'1'}
  }).trim();
}

test('prewires replace exported wiring with fixed copper in DSN coordinates',()=>{
  assert.equal(run(String.raw`
out=prep({"prewires":{"wires":[{"net":"VBUS_5V","layer":"BottomLayer","width":30,"points":[[668,-1760.5],[1175,-1253]]}],
                      "vias":[{"net":"VBUS_5V","at":[1010,-2190]}]}})
assert "1 1 2 2" not in out, "exported wiring kept"
assert out.count("(wiring")==1
assert "(wire (path BottomLayer 30 343 679.5 850 1187)" in out, out
assert "(via via0 685 250" in out
assert out.count("(type protect)")==2
assert out.rstrip().endswith(")")
print("ok")
`),'ok');
});

test('no prewires leaves the DSN without a wiring block',()=>{
  assert.equal(run(String.raw`
out=prep({})
assert "(wiring" not in out
print("ok")
`),'ok');
});

test('prewires reject unknown nets, layers and padstacks instead of dropping them',()=>{
  assert.equal(run(String.raw`
for bad,msg in [({"wires":[{"net":"NOPE","layer":"TopLayer","width":10,"points":[[400,-400],[500,-400]]}]},"not in the DSN network"),
                ({"wires":[{"net":"VBUS_5V","layer":"Inner9","width":10,"points":[[400,-400],[500,-400]]}]},"not a DSN layer"),
                ({"vias":[{"net":"VBUS_5V","at":[400,-400],"padstack":"via9"}]},"padstack"),
                ({"wires":[{"net":"VBUS_5V","layer":"TopLayer","width":0,"points":[[400,-400],[500,-400]]}]},"width"),
                ({"type":"shove_fixed","wires":[]},"protect or fix")]:
    try:
        prep({"prewires":bad}); raise AssertionError("accepted "+msg)
    except ValueError as e:
        assert msg in str(e),(msg,str(e))
out=prep({"prewires":{"type":"fix","wires":[{"net":"$1N5348","layer":"TopLayer","width":5,"points":[[400,-400],[500,-400]]}]}})
assert "(net '$1N5348')" in out and "(type fix)" in out, out
print("ok")
`),'ok');
});
