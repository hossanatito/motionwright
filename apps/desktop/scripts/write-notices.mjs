// `node scripts/write-notices.mjs`, the last step of `pnpm build`. See notices.mjs.
import { writeInstallerNotices } from "./notices.mjs";

try {
  await writeInstallerNotices();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
