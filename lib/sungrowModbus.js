'use strict';

/**
 * Modbus TCP client for Sungrow WiFi/WiNet dongles.
 *
 * Newer dongle firmware wraps Modbus TCP in AES-128-ECB. The session key is obtained via an
 * unencrypted handshake (GET_KEY) and XORed with a fixed key. If the dongle answers the
 * handshake with an all-zero / all-0xFF key, it speaks plain Modbus TCP.
 *
 * Protocol reimplemented after the community library SungrowModbusTcpClient
 * (github.com/rpvelloso/Sungrow-Modbus).
 */

const net = require('node:net');
const crypto = require('node:crypto');

const PRIV_KEY = Buffer.from('Grow#0*2Sun68CbE', 'ascii');
const GET_KEY = Buffer.from([0x68, 0x68, 0x00, 0x00, 0x00, 0x06, 0xf7, 0x04, 0x0a, 0xe7, 0x00, 0x08]);

class ModbusError extends Error {
    constructor(message, code) {
        super(message);
        this.code = code;
    }
}

const EXCEPTIONS = {
    1: 'Illegal function',
    2: 'Illegal data address',
    3: 'Illegal data value',
    4: 'Slave device failure',
    6: 'Slave device busy',
    11: 'Gateway target device failed to respond',
};

/**
 * Timer functions used for socket timeouts. The adapter passes its own this.setTimeout/this.clearTimeout,
 * so no timer survives the adapter's unload; tools and tests fall back to the Node.js timers.
 */
const NODE_TIMERS = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout };

/** Small helper: socket with "read exactly n bytes" semantics */
class Conn {
    constructor(host, port, timeout, timers) {
        this.host = host;
        this.port = port;
        this.timeout = timeout;
        this.timers = timers;
        this.buf = Buffer.alloc(0);
        this.waiter = null;
        this.closed = false;
    }

    open() {
        return new Promise((resolve, reject) => {
            const s = net.createConnection({ host: this.host, port: this.port });
            this.sock = s;
            const t = this.timers.setTimeout(() => {
                s.destroy();
                reject(new ModbusError(`Connection to ${this.host}:${this.port} timed out`, 'ETIMEDOUT'));
            }, this.timeout);
            s.once('connect', () => {
                this.timers.clearTimeout(t);
                resolve();
            });
            s.on('data', d => {
                this.buf = Buffer.concat([this.buf, d]);
                this._check();
            });
            s.on('error', err => {
                this.timers.clearTimeout(t);
                this.err = err;
                this._check();
                reject(err);
            });
            s.on('close', () => {
                this.closed = true;
                this.timers.clearTimeout(t);
                this._check();
                // closed before 'connect' (e.g. by close()): no effect if already resolved
                reject(new ModbusError(`Connection to ${this.host}:${this.port} closed`, 'ECLOSED'));
            });
        });
    }

    _check() {
        const w = this.waiter;
        if (!w) {
            return;
        }
        if (this.buf.length >= w.n) {
            const out = this.buf.subarray(0, w.n);
            this.buf = this.buf.subarray(w.n);
            this.waiter = null;
            this.timers.clearTimeout(w.timer);
            w.resolve(Buffer.from(out));
        } else if (this.closed || this.err) {
            this.waiter = null;
            this.timers.clearTimeout(w.timer);
            w.reject(new ModbusError(`Connection closed (${this.buf.length}/${w.n} bytes received)`, 'ECLOSED'));
        }
    }

    read(n) {
        return new Promise((resolve, reject) => {
            const timer = this.timers.setTimeout(() => {
                this.waiter = null;
                reject(new ModbusError(`No response after ${this.timeout} ms (${this.buf.length}/${n} bytes)`, 'ETIMEDOUT'));
            }, this.timeout);
            this.waiter = { n, resolve, reject, timer };
            this._check();
        });
    }

    write(b) {
        this.sock.write(b);
    }

    close() {
        if (this.sock) {
            this.sock.destroy();
        }
    }
}

class SungrowModbus {
    /**
     * @param {object} o
     * @param {string} o.host
     * @param {number} [o.port]
     * @param {number} [o.unitId]
     * @param {number} [o.timeout] ms
     * @param {'auto'|'on'|'off'} [o.encryption]
     * @param {{setTimeout: Function, clearTimeout: Function}} [o.timers] defaults to the Node.js timers
     */
    constructor(o) {
        this.host = o.host;
        this.port = o.port || 502;
        this.unitId = o.unitId ?? 1;
        this.timeout = o.timeout || 5000;
        this.encryption = o.encryption || 'auto';
        this.timers = o.timers || NODE_TIMERS;
        this.tid = 0;
        this.conn = null;
        this.handshakeConn = null;
        this.stopped = false;
        this.cipherKey = null; // Buffer or null (= plain)
        this.keyInfo = '';
    }

    async _handshake() {
        const c = new Conn(this.host, this.port, this.timeout, this.timers);
        this.handshakeConn = c;
        try {
            await c.open();
            c.write(GET_KEY);
            const resp = await c.read(25);
            const pub = resp.subarray(9, 25);
            const allZero = pub.every(b => b === 0x00);
            const allFF = pub.every(b => b === 0xff);
            if (allZero || allFF) {
                this.cipherKey = null;
                this.keyInfo = 'dongle reports no encryption';
            } else {
                this.cipherKey = Buffer.from(pub.map((b, i) => b ^ PRIV_KEY[i]));
                this.keyInfo = 'dongle uses encrypted communication (AES-128)';
            }
        } finally {
            c.close();
            this.handshakeConn = null;
        }
    }

    /** Throw if stop() was called meanwhile, so no new connection is opened after the adapter is unloaded. */
    _checkStopped() {
        if (this.stopped) {
            throw new ModbusError('Client stopped', 'ESTOPPED');
        }
    }

    async connect() {
        this.close();
        this._checkStopped();
        if (this.encryption === 'off') {
            this.cipherKey = null;
            this.keyInfo = 'encryption disabled in configuration';
        } else {
            try {
                await this._handshake();
            } catch (err) {
                if (this.encryption === 'on') {
                    throw new ModbusError(`Key request failed: ${err.message}`, err.code);
                }
                this.cipherKey = null;
                this.keyInfo = `no answer to key request (${err.message}), trying unencrypted`;
            }
        }
        this._checkStopped();
        this.conn = new Conn(this.host, this.port, this.timeout, this.timers);
        await this.conn.open();
        this._checkStopped();
        this.keyDate = new Date().toDateString();
    }

    close() {
        if (this.handshakeConn) {
            this.handshakeConn.close();
            this.handshakeConn = null;
        }
        if (this.conn) {
            this.conn.close();
            this.conn = null;
        }
    }

    /** Close all connections for good: running requests fail, no new connection is opened. */
    stop() {
        this.stopped = true;
        this.close();
    }

    _encryptFrame(req) {
        const length = req.length;
        const padding = 16 - (length % 16);
        const plain = Buffer.concat([Buffer.from([0x68, 0x68]), req.subarray(2), Buffer.alloc(padding, 0xff)]);
        const c = crypto.createCipheriv('aes-128-ecb', this.cipherKey, null);
        c.setAutoPadding(false);
        const enc = Buffer.concat([c.update(plain), c.final()]);
        return Buffer.concat([Buffer.from([1, 0, length, padding]), enc]);
    }

    async _transact(req) {
        const c = this.conn;
        if (this.cipherKey) {
            c.write(this._encryptFrame(req));
            const hdr = await c.read(4);
            const len = hdr[2];
            const pad = hdr[3];
            const body = await c.read(len + pad);
            const d = crypto.createDecipheriv('aes-128-ecb', this.cipherKey, null);
            d.setAutoPadding(false);
            const plain = Buffer.concat([d.update(body), d.final()]);
            return Buffer.concat([req.subarray(0, 2), plain.subarray(2, len)]);
        }
        c.write(req);
        const mbap = await c.read(7);
        const rest = await c.read(mbap.readUInt16BE(4) - 1);
        return Buffer.concat([mbap, rest]);
    }

    /**
     * Read registers (0-based protocol address!)
     * @param {number} fc 3 = holding, 4 = input
     */
    async readRegisters(fc, address, count) {
        this._checkStopped();
        if (!this.conn || this.conn.closed || this.keyDate !== new Date().toDateString()) {
            await this.connect();
        }
        this.tid = (this.tid + 1) & 0xffff;
        const req = Buffer.alloc(12);
        req.writeUInt16BE(this.tid, 0);
        req.writeUInt16BE(0, 2);
        req.writeUInt16BE(6, 4);
        req.writeUInt8(this.unitId, 6);
        req.writeUInt8(fc, 7);
        req.writeUInt16BE(address, 8);
        req.writeUInt16BE(count, 10);

        let resp;
        try {
            resp = await this._transact(req);
        } catch (err) {
            this.close();
            throw err;
        }
        const rfc = resp[7];
        if (rfc & 0x80) {
            const code = resp[8];
            throw new ModbusError(`Modbus exception ${code}: ${EXCEPTIONS[code] || 'unknown'}`, `MB${code}`);
        }
        const n = resp[8];
        const regs = [];
        for (let i = 0; i < n / 2; i++) {
            regs.push(resp.readUInt16BE(9 + i * 2));
        }
        if (regs.length !== count) {
            throw new ModbusError(`Unexpected response length: ${regs.length} instead of ${count} registers`, 'ELEN');
        }
        return regs;
    }
}

module.exports = { SungrowModbus, ModbusError, PRIV_KEY, GET_KEY };
