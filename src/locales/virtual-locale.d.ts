declare module "virtual:locale-core/*" {
  import type { LocalePack } from "./index";
  const pack: LocalePack;
  export default pack;
}

declare module "virtual:locale-rest/*" {
  import type { LocalePack } from "./index";
  const pack: LocalePack;
  export default pack;
}
