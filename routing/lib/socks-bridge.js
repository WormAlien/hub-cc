// Local HTTP proxy → upstream SOCKS5 with credentials.
//
// Зачем: Chromium игнорирует логин/пароль у SOCKS5 (open-session.js падал кодом 7,
// чтобы не уйти напрямую). Playwright умеет отдавать креды только HTTP-прокси.
// Мост слушает 127.0.0.1 без авторизации и ходит наружу через SOCKS5 с кредами,
// поэтому браузер видит обычный http://127.0.0.1:<port>, а исходящий адрес — прокси.
//
// Только localhost. Никаких логов с адресами и паролями.
'use strict';

const http = require('http');
const net = require('net');
const { SocksClient } = require('socks');

function parseUpstream(seed) {
    const m = /^(socks5?|socks4|socks):\/\/([^:/]+):(\d+)\s*$/i.exec(String(seed.server || ''));
    if (!m) throw new Error('мост: ожидался socks5://host:port');
    return { host: m[2], port: Number(m[3]), username: seed.username, password: seed.password };
}

function start(seed, opts = {}) {
    const up = parseUpstream(seed);
    const type = /socks4/i.test(seed.server) ? 4 : 5;
    const connect = (destHost, destPort) => SocksClient.createConnection({
        proxy: { host: up.host, port: up.port, type, userId: up.username, password: up.password },
        command: 'connect',
        destination: { host: destHost, port: destPort },
        timeout: opts.timeout || 20000,
    });

    const server = http.createServer((req, res) => {
        let target;
        try { target = new URL(req.url); } catch { res.writeHead(400); res.end(); return; }
        if (!/^https?:$/.test(target.protocol)) { res.writeHead(400); res.end(); return; }
        const port = Number(target.port) || (target.protocol === 'https:' ? 443 : 80);
        connect(target.hostname, port).then(({ socket }) => {
            const path = `${target.pathname || '/'}${target.search || ''}`;
            socket.write(`${req.method} ${path} HTTP/1.1\r\n`);
            for (let i = 0; i < req.rawHeaders.length; i += 2) {
                const k = req.rawHeaders[i];
                const v = req.rawHeaders[i + 1];
                if (/^proxy-connection$/i.test(k)) continue;
                socket.write(`${k}: ${v}\r\n`);
            }
            socket.write('\r\n');
            req.pipe(socket);
            socket.pipe(res);
            socket.on('error', () => { try { res.destroy(); } catch { /* already gone */ } });
            res.on('close', () => { try { socket.destroy(); } catch { /* already gone */ } });
        }).catch(() => { try { res.writeHead(502); res.end(); } catch { /* already gone */ } });
    });

    server.on('connect', (req, clientSocket, head) => {
        const [host, portRaw] = String(req.url).split(':');
        const port = Number(portRaw) || 443;
        connect(host, port).then(({ socket }) => {
            clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
            if (head && head.length) socket.write(head);
            socket.pipe(clientSocket);
            clientSocket.pipe(socket);
            socket.on('error', () => { try { clientSocket.destroy(); } catch { /* already gone */ } });
            clientSocket.on('error', () => { try { socket.destroy(); } catch { /* already gone */ } });
            clientSocket.on('close', () => { try { socket.destroy(); } catch { /* already gone */ } });
        }).catch(() => { try { clientSocket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'); } catch { /* already gone */ } });
    });

    return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
            server.removeListener('error', reject);
            const { port } = server.address();
            resolve({ port, server, close: () => new Promise(r => server.close(r)) });
        });
    });
}

module.exports = { start };
