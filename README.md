## Languages
<img src="https://img.shields.io/badge/JavaScript-F7DF1E?style=for-the-badge&logo=javascript&logoColor=black"/>
<img src="https://img.shields.io/badge/Electron-47848F?style=for-the-badge&logo=electron&logoColor=white"/>

( JavaScript , Electron 44 )

## awa
<img src="docs/screenshot.png" width="760"/>

encrypted plain text notes for windows. everything sits in one encrypted file on your pc , no account , no sync , no network code at all

* argon2id and aes-256-gcm , the vault on disk is only ciphertext
* locks on win+l , sleep , a hotkey , idle time and being minimized
* blank in screenshots , screen shares and alt+tab
* copied text stays out of win+v history and gets cleared after a few seconds
* tags , pins , search , archive
* import from standard notes

there's no password recovery. forget it and the notes are gone

## Running it
needs node.js

```
npm install
npm start
```

`npm run pack` builds `dist/awa-win32-x64/awa.exe` , `npm run zip` makes an installer zip with `install.cmd` , no admin needed

`npm test` for the unit tests , `npm run test:e2e` for the lock checks

the vault and settings live in `%APPDATA%/awa`

## Authors
* yokoby
