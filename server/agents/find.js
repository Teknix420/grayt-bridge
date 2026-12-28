// Finds a program on PATH without running anything.
'use strict';

const fs = require('fs');
const path = require('path');

function onPath(name) {
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', '.bat'] : [''];
  for (let dir of (process.env.PATH || process.env.Path || '').split(path.delimiter)) {
    dir = dir.replace(/^"|"$/g, '');
    if (!path.isAbsolute(dir)) continue; // a relative entry means the project folder
    for (const ext of exts) {
      const file = path.join(dir, name + ext);
      try {
        if (!fs.statSync(file).isFile()) continue;
        fs.accessSync(file, fs.constants.X_OK); // on Mac and Linux, skip files that can't be run
        return file;
      } catch {}
    }
  }
  return null;
}

// How to start a program found on PATH, always by its full path: with a bare name, Windows could
// start one of the same name from the project folder. A .cmd shim needs a shell, so it is quoted.
function start(found) {
  return /\.(cmd|bat)$/i.test(found) ? { cmd: `"${found}"`, pre: [], shell: true } : { cmd: found, pre: [] };
}

module.exports = { onPath, start };
