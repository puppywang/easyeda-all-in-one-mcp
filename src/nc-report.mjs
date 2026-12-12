// Pure function injected into the editor by sch_build_netlist.
export function classifyNoConnect(pins, find, wirePoints, floatingPins) {
  const wired = new Set([...wirePoints].map(find));
  const isolated = new Set(floatingPins);
  const ncPins = [], ncConflicts = [], unresolvedPins = [];
  for (const { k, pin, nc } of pins) {
    if (nc) {
      if (!isolated.has(pin) || wired.has(find(k))) ncConflicts.push(pin);
      else ncPins.push(pin);
    } else if (isolated.has(pin)) unresolvedPins.push(pin);
  }
  return { ncPins: ncPins.sort(), ncConflicts: ncConflicts.sort(), unresolvedPins: unresolvedPins.sort() };
}
