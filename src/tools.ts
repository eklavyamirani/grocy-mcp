// The tools Claude sees. What they do is in kitchen.ts.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { RuleError, type Grocy } from './grocy.ts';
import { Kitchen, KINDS, type Kind } from './kitchen.ts';

const INSTRUCTIONS = `The user's household in Grocy: shopping lists, what is in stock, what was bought and wasted, recipes and chores. Everyone who uses this Grocy shares it.
Start with get_overview for the names of the lists, stores, locations and units. Everything is addressed by name; a wrong name is answered with the ones there are.
A shopping list item is either a product or free text. add_to_shopping_list picks the product when the name matches one, and otherwise writes free text, which is fine for something bought once. Only products have a store, a price, stock and history. When the user shops at a store, pass it to get_shopping_list: it returns that store's items and, separately, those with no store, which might be bought there.
Bought something: buy_products. It goes into stock and off the list. Used up or eaten: use_products. Thrown away: use_products with wasted: true. Free text has to become a product first (create_products). When the user plans a shop, look at get_history for what they often waste and say so.
Amounts are in the product's own unit unless you give another. Grocy keeps dates and times in its server's time, UTC, so when the user says "today" pass their local date. undo takes back a purchase, a use or a chore. Deleting products, recipes, chores and lists is only possible in Grocy itself.`;

const name = (max = 200) => z.string().trim().min(1).max(max);
const note = z.string().trim().max(2000);
const amount = z.number().positive().max(1_000_000);
const unit = name(60).describe("A unit's name, when it isn't the product's own");
const isDate = (s: string) => /^\d{4}-\d\d-\d\d$/.test(s) && new Date(`${s}T00:00:00Z`).toJSON()?.startsWith(s);
const date = z.string().refine(isDate, 'Expected a date, YYYY-MM-DD').describe('YYYY-MM-DD');
const itemId = z.number().int().positive().describe('id from get_shopping_list');
const list = name().describe('Shopping list name. Left out = the first list');
const product = name().describe('Product name');
const store = name().describe('Store name');
const barcode = z.string().regex(/^(\d{8}|\d{12,14})$/, 'Expected 8 or 12 to 14 digits');
const dueDays = z.number().int().min(-1).max(3650).describe('Days it usually keeps after buying; -1 = never due');
const minStock = z.number().min(0).max(1_000_000).describe('Grocy reports it missing below this');
const recipe = name().describe('Recipe name');
const servings = z.number().positive().max(1000);
const many = <T extends z.ZodType>(item: T, max = 100) => z.array(item).min(1).max(max);

const READ = { readOnlyHint: true, openWorldHint: false };
const ADD = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
const CHANGE = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false };

export function buildServer(grocy: Grocy): McpServer {
  const server = new McpServer({ name: 'grocy', title: 'Grocy', version: '1.0.0' }, { instructions: INSTRUCTIONS });

  /** A RuleError is the tool's answer; anything else is logged here and kept vague for the caller. */
  function tool<S extends z.ZodObject>(id: string, title: string, description: string, annotations: object, inputSchema: S, work: (kitchen: Kitchen, args: z.output<S>) => Promise<unknown>) {
    server.registerTool(id, { title, description, inputSchema: inputSchema as z.ZodObject, annotations }, async (args) => {
      try {
        return { content: [{ type: 'text' as const, text: JSON.stringify(await work(new Kitchen(grocy), args as z.output<S>)) }] };
      } catch (error) {
        if (!(error instanceof RuleError)) console.error(`${id} failed`, error);
        const text = error instanceof RuleError ? error.message : 'Something went wrong in Grocy. Check what is there before trying again.';
        return { content: [{ type: 'text' as const, text }], isError: true };
      }
    });
  }

  tool('get_overview', 'Get lists, stores and units', 'The names in use: shopping lists with how much is still to buy, stores, storage locations, units and product groups; and the currency.', READ, z.strictObject({}), (k) => k.overview());

  tool('add_name', 'Add a list, store, location, unit or group', 'Adds a shopping list (such as "Wishlist"), a store, a storage location, a unit or a product group.', ADD,
    z.strictObject({ kind: z.enum(Object.keys(KINDS) as [Kind, ...Kind[]]), name: name(80), plural: name(80).optional().describe('For a unit: its plural') }),
    (k, a) => k.addName(a.kind, a.name, a.plural));

  // ---- products
  tool('find_products', 'Find products', 'Products by words in their name, or by barcode, with what is in stock, store and location. A barcode Grocy does not have is looked up in Open Food Facts.', { ...READ, openWorldHint: true },
    z.strictObject({ query: z.string().trim().max(200).optional().describe('Left out = all products'), barcode: barcode.optional() }),
    (k, a) => k.findProducts(a.query, a.barcode));

  tool('create_products', 'Create products', 'New products, up to 50 at once. Search first: the product may exist under another name. All are checked before any is created.', ADD,
    z.strictObject({ products: many(z.strictObject({
      name: name(), unit: name(60).describe('What it is counted in: Piece, Pack, or another unit from get_overview'), location: name().describe('Where it is kept, from get_overview'),
      store: store.optional().describe('Where it is usually bought'), group: name().optional(), barcode: barcode.optional(), minStock: minStock.optional(), dueDays: dueDays.optional(),
    }), 50) }), (k, a) => k.createProducts(a.products));

  tool('update_products', 'Update products', "Changes products: name, location, usual store, group, minimum stock, how long it keeps, or adds a barcode. Fields left out stay; null clears the store or group.", CHANGE,
    z.strictObject({ products: many(z.strictObject({
      product, name: name().optional().describe('New name'), location: name().optional(), store: store.nullable().optional(), group: name().nullable().optional(),
      minStock: minStock.optional(), dueDays: dueDays.optional(), addBarcode: barcode.optional(),
    }), 50) }), (k, a) => k.updateProducts(a.products));

  // ---- shopping lists
  tool('get_shopping_list', 'Get a shopping list', "What is still to buy. With a store: `items` are the products usually bought there, `anyStore` the ones with no store, `otherStores` how many belong elsewhere.", READ,
    z.strictObject({ list: list.optional(), store: store.optional(), includeDone: z.boolean().optional().describe('Also items ticked off but still listed') }),
    (k, a) => k.shoppingList(a.list, a.store, a.includeDone));

  tool('add_to_shopping_list', 'Add to a shopping list', 'Puts things on a list. A name that is a product adds the product, any other adds free text. Something already waiting on the list is not added again: it comes back unchanged in `alreadyThere`, so update_shopping_list can change it.', { ...ADD, idempotentHint: true },
    z.strictObject({ list: list.optional(), items: many(z.strictObject({ name: name(), amount: amount.optional().describe('Default 1'), unit: unit.optional(), note: note.optional().describe('Brand, ripeness, a substitute, a link') })) }),
    (k, a) => k.addToList(a.list, a.items));

  tool('update_shopping_list', 'Update shopping list items', "Changes items: amount, note, list, or ticked off. For free text the note is the whole text. For something bought, buy_products also records it. Fields left out stay; null clears a product's note.", CHANGE,
    z.strictObject({ items: many(z.strictObject({ id: itemId, amount: amount.optional(), unit: unit.optional(), note: note.min(1).nullable().optional(), list: name().optional().describe('Move it to this list'), done: z.boolean().optional() })) }),
    (k, a) => k.updateList(a.items));

  tool('remove_from_shopping_list', 'Remove from a shopping list', 'Takes items off without recording anything. For something bought, use buy_products.', CHANGE,
    z.strictObject({ ids: many(itemId) }), (k, a) => k.removeFromList(a.ids));

  // ---- stock
  tool('buy_products', 'Record purchases', 'Records products as bought: into stock, with when, how much, where and at what price, and off the shopping list. Give itemId for something on a list, or product. Amount defaults to what the list says, store to the usual one. All are checked before any is recorded.', ADD,
    z.strictObject({ purchases: many(z.strictObject({
      itemId: itemId.optional(), product: product.optional(), amount: amount.optional(), unit: unit.optional(),
      totalPrice: z.number().min(0).max(1_000_000).optional().describe('What was paid for the whole amount'), store: store.optional(),
      date: date.optional().describe("Day it was bought, YYYY-MM-DD. Left out = today in UTC"), due: z.union([z.literal('never'), date]).optional().describe('Best-before date, or "never". Left out = from the product'),
      note: note.optional(),
    })) }), (k, a) => k.buy(a.purchases));

  tool('use_products', 'Use up or waste products', 'Takes products out of stock: used, or thrown away with wasted: true. Half a jar is amount 0.5. All are checked before any is recorded.', { ...CHANGE, idempotentHint: false },
    z.strictObject({ products: many(z.strictObject({ product, amount: z.union([amount, z.literal('all')]), unit: unit.optional(), wasted: z.boolean().optional().describe('true = thrown away') })) }),
    (k, a) => k.use(a.products));

  tool('get_stock', 'Get what is in stock', 'What is at home, soonest due first, and what is below its minimum.', READ,
    z.strictObject({ query: name().optional().describe('Only products containing this'), dueWithinDays: z.number().int().min(0).max(365).optional().describe('Only what is due within so many days, or already past it') }),
    (k, a) => k.stock(a.query, a.dueWithinDays));

  tool('get_history', 'Get purchase and waste history', 'What was bought, used and wasted, newest first, with totals. `spent` only counts purchases with a price; `withoutPrice` says how many had none.', READ,
    z.strictObject({ days: z.number().int().min(1).max(3650).optional().describe('How far back. Default 90'), product: name().optional().describe('Only products containing this'), store: store.optional(), wasted: z.boolean().optional().describe('true = only what was wasted') }),
    (k, a) => k.history(a.days ?? 90, a.product, a.store, a.wasted));

  tool('undo', 'Undo', 'Takes back one recorded purchase, use or chore. A purchase undone does not go back on the shopping list.', { ...CHANGE, idempotentHint: false },
    z.strictObject({ transactionId: z.string().regex(/^[0-9a-f]{8,40}$/i).optional().describe('From buy_products, use_products or get_history'), choreExecutionId: z.number().int().positive().optional().describe('From track_chores') })
      .refine((a) => (a.transactionId === undefined) !== (a.choreExecutionId === undefined), 'Give either transactionId or choreExecutionId') as unknown as z.ZodObject<{ transactionId: z.ZodOptional<z.ZodString>; choreExecutionId: z.ZodOptional<z.ZodNumber> }>,
    (k, a) => k.undo(a.transactionId, a.choreExecutionId));

  // ---- recipes
  tool('get_recipes', 'Get recipes', 'All recipes with whether they can be cooked from stock; or, with a name, its ingredients (what is in stock and what is missing) and instructions.', READ,
    z.strictObject({ recipe: recipe.optional() }), (k, a) => k.recipes(a.recipe));

  tool('save_recipe', 'Save a recipe', 'Creates a recipe, or changes the one named in `recipe`. Ingredients must be products (create_products first) and replace all of the old ones. Instructions are plain text and replace the old ones.', CHANGE,
    z.strictObject({
      recipe: name().optional().describe('An existing recipe to change. Left out = a new one'), name: name().optional().describe('Name of a new recipe, or a new name'), servings: servings.optional(), instructions: z.string().trim().max(20_000).optional(),
      ingredients: many(z.strictObject({ product, amount, unit: unit.optional(), note: note.optional() })).optional(),
    }), (k, a) => k.saveRecipe(a));

  tool('shop_for_recipe', 'Shop for a recipe', "Puts what a recipe needs and stock doesn't have on the first shopping list.", { ...ADD, idempotentHint: true },
    z.strictObject({ recipe, servings: servings.optional().describe('Also saved as how many the recipe is for') }), (k, a) => k.shopForRecipe(a.recipe, a.servings));

  tool('cook_recipe', 'Cook a recipe', 'Takes the ingredients out of stock, as far as there are any.', { ...CHANGE, idempotentHint: false },
    z.strictObject({ recipe, servings: servings.optional().describe('Also saved as how many the recipe is for') }), (k, a) => k.cook(a.recipe, a.servings));

  // ---- chores
  tool('get_chores', 'Get chores', 'All chores, soonest first, with when each was last done and whether it is overdue.', READ, z.strictObject({}), (k) => k.chores());

  tool('track_chores', 'Record chores as done', 'Records chores as done, or as skipped this time.', ADD,
    z.strictObject({ chores: many(z.strictObject({ chore: name(), when: z.string().regex(/^\d{4}-\d\d-\d\d \d\d:\d\d(:\d\d)?$/, 'Expected YYYY-MM-DD HH:MM').optional().describe('YYYY-MM-DD HH:MM in UTC. Left out = now'), skipped: z.boolean().optional() })) }),
    (k, a) => k.trackChores(a.chores));

  tool('create_chore', 'Create a chore', 'A new chore with its schedule.', ADD,
    z.strictObject({
      name: name(), description: note.optional(), period: z.enum(['daily', 'weekly', 'monthly', 'yearly', 'manually']), every: z.number().int().min(1).max(365).optional().describe('Every so many days, weeks, months or years. Default 1'),
      weekdays: many(z.enum(['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday']), 7).optional().describe('For weekly'), dayOfMonth: z.number().int().min(1).max(31).optional().describe('For monthly'), start: date.optional().describe('First day, YYYY-MM-DD. Left out = today in UTC'),
    }), (k, a) => k.createChore(a));

  return server;
}
