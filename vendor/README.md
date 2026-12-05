# Bundled Bitcoin kernel

`js-bitcoinkernel-1.0.0-alpha.0-10c2634.tgz` contains the JavaScript binding
and compiled `libbitcoinkernel` libraries. The root package.json references
this archive directly, so a clone includes the kernel binaries. `npm install`
unpacks the binding and installs its Koffi 3.0.1 dependency; it does not build
Bitcoin Core or require a separate kernel checkout.

The archive contains:

| Target | Native library | Minimum system |
| --- | --- | --- |
| macOS Intel / Apple Silicon | `darwin-universal/libbitcoinkernel.dylib` | macOS 11 |
| Linux x64 | `linux-x64/libbitcoinkernel.so` | glibc 2.39 |
| Linux ARM64 | `linux-arm64/libbitcoinkernel.so` | glibc 2.39 |

The binding selects the appropriate library at runtime. Windows is not
bundled. `BITCOINKERNEL_LIB` overrides that selection for a compatible custom
build; ordinary installations should leave it unset.

Each binary has a manifest inside the archive containing its SHA-256 and
Bitcoin source commit: `69ad2a67f26cbf74fbb23d201676822c9dd5c229`.

Archive SHA-256:

```text
2c73351afa4072eff988d7ed651ad2f16a9d29d9a7f0c63ad4e84778121591dd
```

Check it with `shasum -a 256 vendor/js-bitcoinkernel-1.0.0-alpha.0-10c2634.tgz`.
The kernel binary is prebuilt, but bcoin's other native dependencies still
need their normal compiler toolchain. Do not copy an installed node_modules
folder between operating systems or architectures.

## Bcoin database build compatibility

`bdb-1.4.0-patched.tgz` packages the tracked bdb source with the existing
LevelDB C++ atomic-order fix (`std::memory_order_relaxed`). Referencing it
locally prevents npm from replacing that fix with the upstream Git dependency
during installation. This is source code, not a prebuilt database addon;
node-gyp still builds it for the user's system.

Archive SHA-256: `7e876c14c84855fdac050236bce195a2112000bb0ce9df01c389cf6a5314a646`.
