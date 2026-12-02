import { Type } from "typebox";
import { install } from "../lib/adapter.mjs";

export default function (pi: Parameters<typeof install>[0]) {
  install(pi, Type);
}
