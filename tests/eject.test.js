// node tests/eject.test.js — bin/drive-action's eject against fake lsblk and
// udisksctl, so encrypted (LUKS, VeraCrypt, LVM-in-LUKS) drives can be
// checked without one attached. The fakes keep a device tree in a JSON file:
// unmount clears a mount point, lock removes the mappings above a container,
// and power-off refuses a disk that still has an open crypt mapping, as the
// real udisks does.
const fs = require("fs"), os = require("os"), path = require("path"), assert = require("assert")
const { spawnSync } = require("child_process")

const work = fs.mkdtempSync(path.join(os.tmpdir(), "drives-eject-"))
const bin = path.join(work, "bin")
fs.mkdirSync(bin)

// The real script, with only the "is a block device" check relaxed.
const script = path.join(work, "drive-action")
fs.writeFileSync(script, fs.readFileSync(path.join(__dirname, "..", "bin", "drive-action"), "utf8")
  .replace("&& -b $dev ]]", "]]"), { mode: 0o755 })

const common = `
const fs = require("fs"), path = require("path")
const file = process.env.FAKE_STATE
const st = JSON.parse(fs.readFileSync(file, "utf8"))
const save = () => fs.writeFileSync(file, JSON.stringify(st))
const byName = n => st.devices.find(d => d.name === n)
const under = (root, self) => st.devices.filter(d => {
  for (let c = d; c; c = byName(c.pk)) if (c.name === root) return self || d.name !== root
  return false
})
`
fs.writeFileSync(path.join(bin, "lsblk"), `#!/usr/bin/env node
${common}
const args = process.argv.slice(2).filter(a => a !== "--")
let cols = [], full = false, raw = false
for (let i = 0; i < args.length; i++) {
  const a = args[i]
  if (!a.startsWith("-")) continue
  if (a.includes("p")) full = true
  if (a.includes("r")) raw = true
  if (a.endsWith("o")) cols = args[++i].split(",")
}
const dev = args[args.length - 1]
const field = (d, c) => c === "NAME" ? (full ? d.name : path.basename(d.name))
  : c === "TYPE" ? d.type : c === "PKNAME" ? (d.pk || "") : c === "MOUNTPOINT" ? (d.mp || "") : ""
for (const d of under(dev, true)) console.log(cols.map(c => field(d, c)).join(raw ? " " : "  "))
`, { mode: 0o755 })

fs.writeFileSync(path.join(bin, "udisksctl"), `#!/usr/bin/env node
${common}
const args = process.argv.slice(2)
const verb = args[0], dev = args[args.indexOf("-b") + 1]
st.log.push(verb + " " + dev); save()
const fail = (st.fail[verb] || {})[dev]
if (fail) { console.error(fail); process.exit(1) }
if (verb === "unmount") byName(dev).mp = ""
if (verb === "lock") { const gone = under(dev, false).map(d => d.name); st.devices = st.devices.filter(d => !gone.includes(d.name)) }
if (verb === "power-off") {
  if (under(dev, true).some(d => d.type === "crypt")) { console.error("Error powering off drive: The drive in use: Device " + dev + " is in use"); process.exit(1) }
  const gone = under(dev, true).map(d => d.name); st.devices = st.devices.filter(d => !gone.includes(d.name))
}
save()
`, { mode: 0o755 })

function eject(devices, fail) {
  const state = path.join(work, "state.json")
  fs.writeFileSync(state, JSON.stringify({ devices, log: [], fail: fail || {} }))
  const r = spawnSync("bash", [script, "eject", "/dev/sda"], {
    encoding: "utf8", env: Object.assign({}, process.env, { PATH: bin + ":" + process.env.PATH, FAKE_STATE: state })
  })
  const st = JSON.parse(fs.readFileSync(state, "utf8"))
  return { ok: r.status === 0, err: r.stderr.trim(), log: st.log, left: st.devices.map(d => d.name) }
}

const disk = { name: "/dev/sda", type: "disk" }
const part = (n, extra) => Object.assign({ name: "/dev/" + n, type: "part", pk: "/dev/sda" }, extra)
const crypt = (n, pk, mp) => ({ name: "/dev/mapper/" + n, type: "crypt", pk: pk, mp: mp || "" })

// A plain drive: unmount, power off, no lock.
{
  const r = eject([disk, part("sda1", { mp: "/run/media/u/STICK" })])
  assert.ok(r.ok, r.err)
  assert.deepStrictEqual(r.log, ["unmount /dev/sda1", "power-off /dev/sda"])
}

// LUKS beside a plain partition, both mounted: filesystems first, then the
// container is locked, then power-off.
{
  const r = eject([disk, part("sda1", { mp: "/run/media/u/STICK" }), part("sda2"),
    crypt("luks-abc", "/dev/sda2", "/run/media/u/secret")])
  assert.ok(r.ok, r.err)
  assert.deepStrictEqual(r.log, ["unmount /dev/mapper/luks-abc", "unmount /dev/sda1", "lock /dev/sda2", "power-off /dev/sda"])
  assert.deepStrictEqual(r.left, [])
}

// The stuck state: the filesystem was unmounted by hand and the container
// left open. Eject still locks it and powers the drive off.
{
  const r = eject([disk, part("sda2"), crypt("luks-abc", "/dev/sda2")])
  assert.ok(r.ok, r.err)
  assert.deepStrictEqual(r.log, ["lock /dev/sda2", "power-off /dev/sda"])
}

// A LUKS container straight on the disk, no partition table.
{
  const r = eject([disk, crypt("luks-raw", "/dev/sda", "/run/media/u/raw")])
  assert.ok(r.ok, r.err)
  assert.deepStrictEqual(r.log, ["unmount /dev/mapper/luks-raw", "lock /dev/sda", "power-off /dev/sda"])
}

// A VeraCrypt cascade (two stacked mappings, no FSTYPE on the partition) is
// locked once, through the partition.
{
  const r = eject([disk, part("sda1"), crypt("veracrypt1", "/dev/sda1"),
    crypt("veracrypt1_2", "/dev/mapper/veracrypt1", "/run/media/u/vc")])
  assert.ok(r.ok, r.err)
  assert.deepStrictEqual(r.log, ["unmount /dev/mapper/veracrypt1_2", "lock /dev/sda1", "power-off /dev/sda"])
}

// Refused locks stop before power-off with a code the panel translates.
const luks = () => [disk, part("sda2"), crypt("luks-abc", "/dev/sda2", "/run/media/u/secret")]
{
  const r = eject(luks(), { lock: { "/dev/sda2": "Error locking encrypted device /dev/sda2: GDBus.Error:org.freedesktop.UDisks2.Error.NotAuthorizedCanObtain: Not authorized to perform operation" } })
  assert.ok(!r.ok)
  assert.strictEqual(r.err, "E:lock-not-authorized")
  assert.ok(!r.log.includes("power-off /dev/sda"))
}
{
  const r = eject(luks(), { lock: { "/dev/sda2": "Error locking encrypted device /dev/sda2: GDBus.Error:org.freedesktop.UDisks2.Error.NotAuthorizedDismissed: Dismissed" } })
  assert.strictEqual(r.err, "E:cancelled")
}
{
  const r = eject(luks(), { lock: { "/dev/sda2": "Error locking encrypted device /dev/sda2: GDBus.Error:org.freedesktop.UDisks2.Error.Failed: Device /dev/sda2 is not an encrypted device" } })
  assert.strictEqual(r.err, "E:lock-unmanaged")
}
{
  // LVM volumes inside the container keep it open.
  const r = eject([disk, part("sda2"), crypt("luks-abc", "/dev/sda2"),
    { name: "/dev/mapper/vg-root", type: "lvm", pk: "/dev/mapper/luks-abc", mp: "/run/media/u/root" }],
    { lock: { "/dev/sda2": "Error locking encrypted device /dev/sda2: GDBus.Error:org.freedesktop.UDisks2.Error.Failed: Error locking: Device or resource busy" } })
  assert.deepStrictEqual(r.log, ["unmount /dev/mapper/vg-root", "lock /dev/sda2"])
  assert.strictEqual(r.err, "E:lvm-active:vg-root")
}

fs.rmSync(work, { recursive: true, force: true })
console.log("eject tests passed")
