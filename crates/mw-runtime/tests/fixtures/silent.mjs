// Never answers and never exits by itself.
import { connect } from "node:net";

connect(Number(process.env.PORT), "127.0.0.1").on("error", () => {});
setInterval(() => {}, 1000);
