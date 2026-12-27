import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
const modulePath=fileURLToPath(new URL('../pcb-flow/dsn_prep.py',import.meta.url));
const prefix=String.raw`import importlib.util,json,sys,tempfile
from pathlib import Path
spec=importlib.util.spec_from_file_location("dsn_prep_under_test",sys.argv[1])
m=importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
def document(classes, nets=("A","B")):
    return '(pcb "board (test)" (structure (layer TopLayer (type signal)) (layer Inner1 (type power)) (layer BottomLayer (type signal))) (network '+''.join('(net "'+n+'" (pins U1-1 U2-1))' for n in nets)+classes+'))'
def rule(**entries):
    return {"net_rules":entries}
`;
function run(source){
  return execFileSync('python',['-c',prefix+'\n'+source,modulePath],{
    encoding:'utf8',timeout:15000,
    env:{...process.env,OMP_NUM_THREADS:'1',OPENBLAS_NUM_THREADS:'1',MKL_NUM_THREADS:'1'}
  }).trim();
}
const poured = String.raw`
dsn = '''(pcb "saved (test)"
  (parser (string_quote "))
  (structure
    (layer Inner1 (type signal))
    (layer Inner2 (type signal))
    (layer BottomLayer (type signal))
    (plane GND (polygon Inner1 0 1 2 3 4 5 6) (window (polygon Inner1 0 1 2 2 3 3 2)))
    (plane "GND" (polygon BottomLayer 0 1 2 3 4 5 6))
    (plane GND (polygon BottomLayer 0 7 8 9 10 11 12))
  )
  (placement)
  (network (net "GND" (pins J1-1)))
)'''
base = dict(board_half_x=20, board_half_y=10, pours=[dict(net="GND", layers=[15,2])])
`;
test('existing plane islands and windows survive and inner layers stay reserved',()=>{
  assert.equal(run(poured+String.raw`
t, info = m.declare_planes(dsn, base)
assert t == dsn.replace('Inner1 (type signal)', 'Inner1 (type power)')
assert info == ['GND@Inner1 (power)', 'GND@BottomLayer']
assert m.declare_planes(t, base)[0] == t
assert m.declare_planes(dsn, {**base, 'dsn_planes':'shared'})[0] == dsn
assert m.declare_planes(dsn, {**base, 'dsn_planes':'off'}) == (dsn, [])
print("ok")
`),'ok');
});
test('a partially poured board receives only missing net-layer pairs',()=>{
  assert.equal(run(poured+String.raw`
base['pours'].append(dict(net="+3V3",layers=[16]))
s, _ = m.declare_planes(dsn,base)
assert s.count('(plane ') == 4
assert s.count('(plane +3V3 (polygon Inner2 ') == 1 and 'Inner2 (type power)' in s
assert m.declare_planes(s,base)[0] == s
compact = ' '.join(dsn.split())
merged, _ = m.declare_planes(compact,base)
structure, = m._layer_scope_tree(merged).children_named('structure')
assert len(structure.children_named('plane')) == 4
print("ok")
`),'ok');
});
test('an unrecognized exported plane fails before falling back to a rectangle',()=>{
  assert.equal(run(poured+String.raw`
try:
    m.declare_planes(dsn.replace('(polygon Inner1','(unknown Inner1'),base)
except ValueError as exc:
    assert "exported DSN plane" in str(exc)
else:
    raise AssertionError("an unsupported plane was ignored")
print("ok")
`),'ok');
});
test('without explicit layers DSN bytes are unchanged',()=>{
  assert.equal(run(String.raw`
s='  opaque legacy input\n'
assert m.apply_net_layers(s,rule(default={"width":5,"clearance":6}))[0]==s
print("ok")
`),'ok');
});
test('actual EasyEDA uppercase PCB header and mixed-case keywords preserve exact names',()=>{
  assert.equal(run(String.raw`
s='''(PCB "PCB2"
  (parser (host_cad "EasyEDA Pro") (host_version "4.1.126"))
  (resolution mil 1000)
  (STRUCTURE (LAYER "TopLayer" (TYPE SIGNAL)) (Layer "BottomLayer" (Type signal)))
  (NETWORK (NET "FB 1" (PINS U1-1 U2-1))
    (CLASS "Local Feedback" "FB 1" (CIRCUIT (USE_VIA via0) (USE_LAYER "BottomLayer"))
      (RULE (WIDTH 5) (CLEARANCE 6)))))'''
t,done=m.apply_net_layers(s,rule(**{"FB 1":{"layers":["TopLayer"]}}))
assert t==s.replace('(USE_LAYER "BottomLayer")','(use_layer "TopLayer")')
assert done==["FB 1@TopLayer"]
for cfg in (rule(**{"fb 1":{"layers":["TopLayer"]}}),rule(**{"FB 1":{"layers":["toplayer"]}})):
    try: m.apply_net_layers(s,cfg)
    except ValueError: pass
    else: raise AssertionError("net/layer names must remain case-sensitive")
print("ok")
`),'ok');
});
test('a local class keeps width, clearance, via and unrelated class behavior',()=>{
  assert.equal(run(String.raw`
s=document('(class a "A" (circuit (use_via via0) (length 10 0)) (rule (width 5) (clearance 6)))(class b "B" (rule (width 20)))')
t,done=m.apply_net_layers(s,rule(A={"layers":["TopLayer"]}))
assert done==["A@TopLayer"]
assert '(use_via via0)' in t and '(length 10 0)' in t
assert '(width 5)' in t and '(clearance 6)' in t
assert '(class b "B" (rule (width 20)))' in t
assert t.count('(use_layer "TopLayer")')==1
assert m.apply_net_layers(t,rule(A={"layers":["TopLayer"]}))[0]==t
print("ok")
`),'ok');
});
test('existing layer restriction is replaced without duplicating circuit rules',()=>{
  assert.equal(run(String.raw`
s=document('(class a "A" (circuit (use_via via0) (use_layer BottomLayer)) (rule (width 5)))')
t,_=m.apply_net_layers(s,rule(A={"layers":["TopLayer"]}))
assert '(use_layer BottomLayer)' not in t
assert t.count('(use_layer ')==1
assert '(use_via via0)' in t
print("ok")
`),'ok');
});
test('mixed shared classes reject instead of narrowing an unrelated net',()=>{
  assert.equal(run(String.raw`
s=document('(class shared "A" "B" (rule (width 5)))')
for cfg in (rule(A={"layers":["TopLayer"]}),rule(A={"layers":["TopLayer"]},B={"layers":["BottomLayer"]})):
    try: m.apply_net_layers(s,cfg)
    except ValueError: pass
    else: raise AssertionError("mixed shared class accepted")
t,done=m.apply_net_layers(s,rule(A={"layers":["TopLayer"]},B={"layers":["TopLayer"]}))
assert done==["A@TopLayer","B@TopLayer"] and t.count("(circuit ")==1
print("ok")
`),'ok');
});
test('invalid, absent, power-layer and ambiguous class constraints reject',()=>{
  assert.equal(run(String.raw`
s=document('(class a "A" (rule (width 5)))')
bad=[rule(A={"layers":[]}),rule(A={"layers":"TopLayer"}),rule(A={"layers":["TopLayer","TopLayer"]}),
     rule(A={"layers":["Missing"]}),rule(A={"layers":["Inner1"]}),rule(MISSING={"layers":["TopLayer"]}),
     rule(default={"layers":["TopLayer"]}),rule(B={"layers":["TopLayer"]})]
for cfg in bad:
    try: m.apply_net_layers(s,cfg)
    except ValueError: pass
    else: raise AssertionError(str(cfg))
duplicate=document('(class a "A" (rule (width 5)))(class a2 "A" (rule (width 6)))')
try: m.apply_net_layers(duplicate,rule(A={"layers":["TopLayer"]}))
except ValueError: pass
else: raise AssertionError("duplicate classes accepted")
print("ok")
`),'ok');
});
test('layers-only override preserves inherited differential width and clearance',()=>{
  assert.equal(run(String.raw`
with tempfile.TemporaryDirectory() as td:
    p=Path(td); src=p/"in.dsn"; dst=p/"out.dsn"; cfg=p/"floorplan.json"
    src.write_text(document('(class A "A" (circuit (use_via via0)) (rule (width 6) (clearance 9)))(class B "B" (circuit (use_via via0)) (rule (width 6) (clearance 9)))'),encoding="utf-8")
    config=rule(default={"width":5,"clearance":6},A={"layers":["TopLayer"]})
    config["diff_pairs"]=[{"p":"A","n":"B","width_mil":9.5,"gap_mil":6,"max_skew_mm":.127}]
    cfg.write_text(json.dumps(config),encoding="utf-8")
    import contextlib,io
    with contextlib.redirect_stdout(io.StringIO()): m.main(str(src),str(dst),str(cfg))
    result=dst.read_text(encoding="utf-8")
    assert result.count("(width 9.5)")==2
    assert result.count("(clearance 6)")==2
    assert result.count("(use_layer ")==1
    assert result.count("(use_via via0)")==2
print("ok")
`),'ok');
});
test('quoted names with parentheses are parsed as atoms, not scope delimiters',()=>{
  assert.equal(run(String.raw`
s=document('(class "local (feedback)" "FB 1" (circuit (use_via via0)) (rule (width 5)))',nets=("FB 1",))
t,done=m.apply_net_layers(s,rule(**{"FB 1":{"layers":["BottomLayer"]}}))
assert done==["FB 1@BottomLayer"] and '"local (feedback)" "FB 1"' in t
assert '(use_layer "BottomLayer")' in t
print("ok")
`),'ok');
});
test('preparation applies layer rules after width rewrite and rejects before writing bad output',()=>{
  assert.equal(run(String.raw`
with tempfile.TemporaryDirectory() as td:
    p=Path(td); src=p/"in.dsn"; dst=p/"out.dsn"; cfg=p/"floorplan.json"
    src.write_text(document('(class A "A" (circuit (use_via via0)) (rule (width 6) (clearance 9)))'),encoding="utf-8")
    config=rule(default={"width":5,"clearance":6},A={"width":10,"clearance":6,"layers":["TopLayer"]})
    cfg.write_text(json.dumps(config),encoding="utf-8")
    import contextlib,io
    with contextlib.redirect_stdout(io.StringIO()): m.main(str(src),str(dst),str(cfg))
    result=dst.read_text(encoding="utf-8")
    assert "(width 10)" in result and '(use_layer "TopLayer")' in result
    dst.unlink()
    config["net_rules"]["A"]["layers"]=["Inner1"]
    cfg.write_text(json.dumps(config),encoding="utf-8")
    try:
        with contextlib.redirect_stdout(io.StringIO()): m.main(str(src),str(dst),str(cfg))
    except ValueError: pass
    else: raise AssertionError("power layer accepted")
    assert not dst.exists()
print("ok")
`),'ok');
});
