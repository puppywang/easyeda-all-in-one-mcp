async (a) => {
  const guarded = await guardPcbSource(r, a.expected);
  return clearPcbRouting(r, { ...guarded, expected: a.expected, removePours: a.removePours === true });
}
