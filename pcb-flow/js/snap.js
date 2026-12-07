async (a) => {
  const L = r.pcb_Layer;
  for (const id of a.hide || []) await L.setLayerInvisible(id);
  await new Promise(z => setTimeout(z, 1200));
  const img = await r.dmt_EditorControl.getCurrentRenderedAreaImage();
  for (const id of a.hide || []) await L.setLayerVisible(id);
  const buf = new Uint8Array(await img.arrayBuffer());
  let s = ''; for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
  return { type: img.type, b64: btoa(s) };
}
