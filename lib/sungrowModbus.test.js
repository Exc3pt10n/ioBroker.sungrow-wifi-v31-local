"use strict";

const { expect } = require("chai");
const { SungrowModbus } = require("./sungrowModbus");
const { startDongle } = require("../test/mockDongle");

describe("SungrowModbus", () => {
  for (const encrypted of [true, false]) {
    describe(encrypted ? "encrypted dongle" : "plain dongle", () => {
      let dongle;
      let mb;
      beforeEach(async () => {
        dongle = await startDongle({ encrypted });
        mb = new SungrowModbus({ host: "127.0.0.1", port: dongle.port, timeout: 2000 });
      });
      afterEach(async () => {
        mb.close();
        await dongle.close();
      });

      it("detects the encryption via handshake", async () => {
        await mb.readRegisters(4, 4999, 1);
        expect(mb.cipherKey !== null).to.equal(encrypted);
        expect(mb.keyInfo).to.match(encrypted ? /encrypted communication/ : /no encryption/);
      });

      it("reads input registers", async () => {
        const regs = await mb.readRegisters(4, 4999, 2);
        expect(regs).to.deep.equal([0x0123, 36]);
      });

      it("reuses the connection for further requests", async () => {
        await mb.readRegisters(4, 4999, 1);
        await mb.readRegisters(4, 5002, 1);
        expect(dongle.requests).to.equal(2);
        // handshake connection + one data connection
        expect(dongle.connections).to.equal(2);
      });

      it("reports Modbus exceptions", async () => {
        await expect(mb.readRegisters(3, 0, 1)).to.be.rejectedWith(/exception 1: Illegal function/);
      });
    });
  }

  it("talks plain without handshake when encryption is off", async () => {
    const dongle = await startDongle({ encrypted: false });
    const mb = new SungrowModbus({ host: "127.0.0.1", port: dongle.port, encryption: "off", timeout: 2000 });
    try {
      expect(await mb.readRegisters(4, 4999, 1)).to.deep.equal([0x0123]);
      expect(dongle.connections).to.equal(1);
    } finally {
      mb.close();
      await dongle.close();
    }
  });

  it("stop() aborts a running handshake and opens no further connection", async () => {
    const dongle = await startDongle({ encrypted: true });
    const mb = new SungrowModbus({ host: "127.0.0.1", port: dongle.port, timeout: 2000 });
    try {
      const pending = mb.readRegisters(4, 4999, 1);
      setImmediate(() => mb.stop());
      await expect(pending).to.be.rejected;
      await new Promise((r) => setTimeout(r, 300));
      expect(dongle.connections).to.be.at.most(1);
      await expect(mb.readRegisters(4, 4999, 1)).to.be.rejectedWith(/stopped/);
      expect(dongle.connections).to.be.at.most(1);
    } finally {
      mb.stop();
      await dongle.close();
    }
  });

  it("reports an error when the dongle is unreachable", async () => {
    const dongle = await startDongle();
    const port = dongle.port;
    await dongle.close();
    const mb = new SungrowModbus({ host: "127.0.0.1", port, timeout: 1000 });
    await expect(mb.readRegisters(4, 4999, 1)).to.be.rejected;
    expect(mb.keyInfo).to.match(/no answer to key request/);
  });
});
