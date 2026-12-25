'use strict';
// The existing receiver deploy/rollback unit is a single JS file. Keep both
// rank modules inside that unit, including when comparing checksums in dry-run.
const fs = require('node:fs');
const path = require('node:path');
function bundleReceiver(file) {
    const dir = path.join(path.dirname(file),'lib');
    const source = fs.readFileSync(file, 'utf8');
    function embed(name) {
        const code = fs.readFileSync(path.join(dir, name+'.js'), 'utf8')
            .replace(/require\(['"]\.\/rank-stats['"]\)/g, () => embed('rank-stats'));
        if (/require\(['"]\./.test(code)) throw new Error(`Unbundled local dependency in ${name}`);
        return `(function(module){\n${code}\nreturn module.exports;\n})({exports:{}})`;
    }
    return source.replace(/require\(['"]\.\/lib\/(rank-receiver|rank-stats)['"]\)/g, (_, name) => embed(name));
}
module.exports = { bundleReceiver };
