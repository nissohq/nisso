// The server pack's units/ files as JSON (`{ name: text }`), for scripts/server/pack.mjs --units. Built with Vite's SSR
// build by build-server-pack.sh (the units come from src/core/vps/units.ts, never written by hand).
import { serverPackUnits } from '../../src/core/vps/units'

process.stdout.write(`${JSON.stringify(serverPackUnits(process.argv[2] ?? 'hermesapp'), null, 1)}\n`)
