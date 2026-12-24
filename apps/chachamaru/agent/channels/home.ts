import { defineChannel, GET, HEAD } from "eve/channels";

import { respondWithHomePage } from "#endpoints/home.ts";

const respond = (request: Request): Promise<Response> =>
  Promise.resolve(respondWithHomePage(request));

// The bot's home page, in place of eve's default one, which this file's name
// replaces. The page is static and public, and the route reaches neither the
// agent nor GitHub, so it takes no authenticator. eve answers HEAD only for a
// route that declares it.
export default defineChannel({
  routes: [GET("/", respond), HEAD("/", respond)],
});
