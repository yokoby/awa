// entry for the e2e run. electron shows an error box for a main process error, here it is printed
// and electron exits instead, so a broken test never puts a window on the screen
import { app } from 'electron'

const SUITES = ['lock', 'clip']

const die = (e) => {
  console.error(e)
  app.exit(1)
}
process.on('uncaughtException', die)
process.on('unhandledRejection', die)
// run.js hands the suite over as the one argument after this file
const suite = process.argv[2] ?? 'lock'
if (SUITES.includes(suite)) import(`./${suite}.js`).catch(die)
else die(new Error(`no e2e suite named ${suite}`))
