// Runs tests/cases.json through the page's simulator (js/bus.js) and prints the capture lines as
// JSON, for tests/firmware_test.py to compare with the firmware's. The command parsing here is
// the page's own (js/sim.js), so this also checks that the simulator understands the commands
// exactly as the firmware does.
//   node tests/sim_dump.mjs > /tmp/sim.json
import { readFileSync } from 'node:fs';
import { SimBoard } from '../js/sim.js';

const { cases } = JSON.parse(readFileSync(new URL('./cases.json', import.meta.url), 'utf8'));
const out = {};
for (const c of cases) {
  const w = c.world;
  const board = new SimBoard({ uartLoop: w.uart_loop ?? true, pullups: w.pullups ?? true, i2cAddr: 0x48, spiDev: w.spi_dev ?? 'flash' }, { instant: true });
  const lines = [];
  board.onLine = (o) => { if (o.t === 'cap' || o.t === 'error') lines.push(o); };
  await board.connect();
  for (const cmd of c.cmds) await board.send(cmd);
  out[c.name] = lines;
}
console.log(JSON.stringify(out));
