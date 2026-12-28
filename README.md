# grocy-mcp

Claude's connector for [Grocy](https://grocy.info): shopping lists, purchases, waste, stock, recipes and chores, over MCP. It runs next to Grocy on the personal app platform, at `https://grocy.<domain>/mcp`.

Add that URL in Claude (Settings → Connectors) and sign in with your passkey.

| Tools | |
|---|---|
| `get_overview`, `add_name` | Lists, stores, locations, units, product groups |
| `find_products`, `create_products`, `update_products` | Products by name or barcode |
| `get_shopping_list`, `add_to_shopping_list`, `update_shopping_list`, `remove_from_shopping_list` | Items with an amount and a note, by store |
| `buy_products` | Into stock, with date, amount, price and store; off the list |
| `use_products` | Used up, or wasted |
| `get_stock`, `get_history`, `undo` | What is at home, what is due, what was bought and wasted and what that cost |
| `get_recipes`, `save_recipe`, `shop_for_recipe`, `cook_recipe` | Recipes |
| `get_chores`, `track_chores`, `create_chore` | Chores |

Deleting products, recipes, chores and lists is only possible in Grocy.

## Limits, from Grocy

- A product has one usual store. Free text on a list has none, so filtering by store returns it separately, as "any store".
- Only products can be bought into stock. Free text has to become a product first.
- Waste has an amount and a cost, but no reason.
- Dates are in UTC. A purchase has a day; the time in the history is when it was recorded.
- Several writes are not one transaction. Everything is checked before the first write; if Grocy still fails halfway, the answer says what was done.

## How it signs in

The server checks Claude's bearer token (issuer, audience, expiry; group and email from Pocket ID), then calls Grocy with that email in `X-Auth-Request-Email`. Grocy trusts that header from inside its namespace, on its API too, so there is no API key and Grocy books everything to the person who asked.

**So whoever can run code in this server can act as any Grocy user.** It must be the only thing, besides the platform sign-in, that can reach Grocy.

Text sent to Grocy goes through `plain()` in `src/grocy.ts`, which replaces anything Grocy's pages could take for HTML.

## Development

Node 22.18 or later runs the TypeScript directly. The tests need an empty Grocy, and fill it:

```sh
docker run -d --rm --name grocy-test -p 8090:8080 \
  -e 'GROCY_AUTH_CLASS=Grocy\Middleware\Auth\ReverseProxyAuthMiddleware' \
  -e GROCY_REVERSE_PROXY_AUTH_HEADER=X-Auth-Request-Email docker.io/bbx0/grocy:4.7.1
curl -s --retry 30 --retry-all-errors -o /dev/null -H 'X-Auth-Request-Email: setup@example.test' localhost:8090

npm ci
npm run check
GROCY_TEST_URL=http://localhost:8090 npm test
docker stop grocy-test
```

| File | |
|---|---|
| `src/tools.ts` | The tools and what they accept |
| `src/kitchen.ts` | What they do, in names instead of ids |
| `src/grocy.ts` | Grocy's API, and safe text |
| `src/auth.ts`, `src/index.ts` | The token check and the HTTP side |

A push to `main` builds and attests the image. `scripts/promote azure grocy <sha>` in app-platform releases it (records 0052 and 0221 there). When app-platform moves to another Grocy version, change it in `.github/workflows/test.yml` too.
