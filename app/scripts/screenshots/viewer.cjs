// A bare window on one address, for the phone view (take.mjs drives it).
const { app, BrowserWindow } = require('electron')
app.setPath('userData', `${process.env.HOME}/viewer`)
app.whenReady().then(() => new BrowserWindow({ width: 430, height: 900 }).loadURL(process.env.VIEW_URL))
