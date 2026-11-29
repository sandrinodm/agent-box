# @agent-box/images

Builds and stores the base template that new boxes start from. A template contains the selected agents and no credentials.

```ts
import { buildImage } from '@agent-box/images';

const templateId = buildImage(backend, build);
```

`build` is `{ home, refresh, agents, withBuildLock, onProgress }`. `buildImage` creates a disposable builder machine, installs the agents named by each adapter's `install` metadata, packs the machine, boots two clones to verify the pack, and publishes it under `<home>/images/<template-id>/`. With `refresh` false it reuses a matching published template. `home` is the abx home, `~/.abx` by default.

This package does not choose the build lock. `withBuildLock` must hold an exclusive lock for the whole build. `apps/cli/src/commands/image.ts` passes `locks/images/build.lock`. `abx image build --rebuild` sets `refresh`.

`readImage`, `readVerifiedImage`, `currentImageId`, and `matchesImageDigest` read the published template. The CLI keeps credential verification receipts in that directory, so a new template starts with none. `ImageError` carries a `code`.

Depends on [`agent-api`](../agent-api/README.md), [`guest`](../guest/README.md), [`host-platform`](../host-platform/README.md), [`network`](../network/README.md), and [`smolvm`](../smolvm/README.md).
