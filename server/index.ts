/** Production entry point: the app itself is in app.ts so the tests can run it without listening on a port. */
import { existsSync } from "node:fs";
import { createApp, DIST } from "./app.js";

const PORT = Number(process.env.PORT ?? 3000);
const KEY = process.env.ETHERSCAN_API_KEY;
const PASSWORD = process.env.CHECKER_PASSWORD ?? "";

createApp({ key: KEY, password: PASSWORD }).listen(PORT, () => {
  console.log(`listening on :${PORT}; login gate ${PASSWORD ? "on" : "OFF (CHECKER_PASSWORD unset)"}; etherscan proxy ${KEY && PASSWORD ? "enabled" : "disabled"}; static ${existsSync(DIST) ? "dist/" : "missing"}`);
});
