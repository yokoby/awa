// child for the interrupted save test: opens the vault and saves new generations until it is killed
import * as vault from '../../lib/vault.js'

const [dir, password] = process.argv.slice(2)
const state = await vault.open(dir, password)
const blob = 'x'.repeat(2 * 1024 * 1024)
for (let gen = 1; ; gen++) {
  await vault.save(dir, state, { gen, blob })
  process.stdout.write(`${gen}\n`)
}
