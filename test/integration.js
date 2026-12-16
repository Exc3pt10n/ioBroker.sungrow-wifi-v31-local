const path = require("path");
const { tests } = require("@iobroker/testing");
const chai = require("chai");
const { startDongle } = require("./mockDongle");

const PORT = 18502;

tests.integration(path.join(__dirname, ".."), {
  // Stable js-controller version instead of the nightly development version ("dev"):
  // matches real installations and does not break on faulty nightly builds
  controllerVersion: "latest",
  defineAdditionalTests({ suite }) {
    for (const [i, encrypted] of [false, true].entries()) {
      suite(`Poll of the (simulated) WiFi dongle, ${encrypted ? "encrypted" : "plain"}`, (getHarness) => {
        let dongle;
        before(async () => {
          dongle = await startDongle({ encrypted, port: PORT + i });
        });
        after(() => dongle && dongle.close());

        it("writes the data points and sets info.connection", async function () {
          this.timeout(60000);
          const harness = getHarness();
          await harness.changeAdapterConfig("sungrow-wifi-v31-local", {
            native: { host: "127.0.0.1", port: PORT + i, unitId: 1, encryption: "auto", interval: 5 },
          });
          await harness.startAdapterAndWait();
          await new Promise((r) => setTimeout(r, 3000));

          const get = (id) => harness.states.getStateAsync(`sungrow-wifi-v31-local.0.${id}`);
          chai.expect((await get("info.connection")).val).to.equal(true);
          chai.expect((await get("inverter.activePower")).val).to.equal(2950);
          chai.expect((await get("inverter.totalYield")).val).to.equal(100000);
          chai.expect((await get("inverter.temperature")).val).to.equal(-2);
          chai.expect((await get("inverter.nominalPower")).val).to.equal(3.6);
          chai.expect((await get("inverter.workStateText")).val).to.equal("Running");
          chai.expect((await get("inverter.dailyYield")).ack).to.equal(true);

          const obj = await harness.objects.getObjectAsync("sungrow-wifi-v31-local.0.inverter.activePower");
          chai.expect(obj.common.unit).to.equal("W");
          chai.expect(obj.common.name).to.equal("AC active power");
          chai.expect((await get("info.lastUpdate")).val).to.be.a("number");
          await harness.stopAdapter();
        });
      });
    }

    suite("Restart and unload", (getHarness) => {
      let dongle;
      before(async () => {
        dongle = await startDongle({ encrypted: true, port: PORT + 5 });
      });
      after(() => dongle && dongle.close());

      it("keeps names changed by the user and opens no connection after unload", async function () {
        this.timeout(90000);
        const harness = getHarness();
        const id = "sungrow-wifi-v31-local.0.inverter.activePower";
        // object from an older version, renamed by the user
        await harness.objects.setObjectAsync(id, {
          type: "state",
          common: { name: "My PV power", type: "number", role: "value.power", read: true, write: false, unit: "W" },
          native: {},
        });
        await harness.changeAdapterConfig("sungrow-wifi-v31-local", {
          native: { host: "127.0.0.1", port: PORT + 5, unitId: 1, encryption: "auto", interval: 5 },
        });
        await harness.startAdapterAndWait();
        await new Promise((r) => setTimeout(r, 3000));
        const obj = await harness.objects.getObjectAsync(id);
        chai.expect(obj.common.name).to.equal("My PV power");
        chai.expect(obj.common.role).to.equal("value.power.active");

        await harness.stopAdapter();
        chai.expect((await harness.states.getStateAsync("sungrow-wifi-v31-local.0.info.connection")).val).to.equal(false);
        const before = dongle.connections;
        await new Promise((r) => setTimeout(r, 7000));
        chai.expect(dongle.connections).to.equal(before);
      });
    });

    suite("Dongle unreachable", (getHarness) => {
      it("starts anyway and reports no connection", async function () {
        this.timeout(60000);
        const harness = getHarness();
        await harness.changeAdapterConfig("sungrow-wifi-v31-local", {
          native: { host: "127.0.0.1", port: PORT + 9, unitId: 1, encryption: "auto", interval: 5 },
        });
        await harness.startAdapterAndWait();
        await new Promise((r) => setTimeout(r, 3000));
        chai.expect((await harness.states.getStateAsync("sungrow-wifi-v31-local.0.info.connection")).val).to.equal(false);
        chai.expect(harness.isAdapterRunning()).to.equal(true);
        await harness.stopAdapter();
      });
    });
  },
});
