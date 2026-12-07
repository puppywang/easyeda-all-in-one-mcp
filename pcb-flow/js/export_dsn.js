async (a) => {
  const f = await r.pcb_ManufactureData.getDsnFile();
  return { text: await f.text() };
}
