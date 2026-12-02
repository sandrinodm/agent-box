# Third-party notices

## scriptc runtime

The `abx` release binaries statically link the [scriptc v0.4.17 runtime](https://github.com/vercel-labs/scriptc/tree/v0.4.17/packages/runtime), licensed under Apache-2.0. Each binary archive contains `licenses/scriptc/scriptc-runtime.txt` and the dependency licenses and notices from the corresponding platform's scriptc runtime pack. The archive also includes [notices carried in the runtime source](licenses/scriptc-source-notices.txt).

## Pi install lock

The guest installer embeds the [Pi v1.7.0 install manifest and lockfile](https://github.com/earendil-works/pi/tree/v1.7.0/packages/coding-agent/install-lock). Agent Box adds the eight SHA-512 integrity values missing from the published lockfile. The [upstream MIT license](licenses/pi-install-lock.txt) accompanies the source and each release archive.

## smolvm test fixture

The source tree's `packages/smolvm/src/fixtures/smolvm-1.38.2-wrapper.fixture` is an unmodified copy of [`scripts/smolvm-wrapper.sh` from smolvm v1.38.2](https://github.com/smol-machines/smolvm/blob/v1.38.2/scripts/smolvm-wrapper.sh). Copyright 2024-2025 smolvm contributors. The fixture is licensed under Apache-2.0. The [upstream license](https://github.com/smol-machines/smolvm/blob/v1.38.2/LICENSE) is reproduced beside the fixture.
