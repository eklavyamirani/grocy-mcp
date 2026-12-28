// What the tools do, in names instead of Grocy's ids. Grocy accepts duplicate
// product names, unknown list ids and any chore schedule, so those are checked
// here. It has no transaction over several calls either: every name and amount
// is resolved before the first write, and writes then go one at a time.
import { fromHtml, plain, RuleError, toHtml, type Grocy, type Row } from './grocy.ts';

const NEVER = '2999-12-31';
const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
const round = (n: number, places = 2) => Number(n.toFixed(places));
const quoted = (names: string[]) => names.map((n) => `"${n}"`).join(', ');
const by = (rows: Row[]) => new Map(rows.map((r) => [r.id as number, r]));
/** Without its empty fields, to keep answers short. */
const brief = <T extends Row>(row: T) => Object.fromEntries(Object.entries(row).filter(([, v]) => v !== null && v !== undefined && v !== '' && v !== false));

export const KINDS = { shopping_list: 'shopping_lists', store: 'shopping_locations', location: 'locations', unit: 'quantity_units', product_group: 'product_groups' } as const;
export type Kind = keyof typeof KINDS;
const LABEL: Record<Kind, string> = { shopping_list: 'shopping list', store: 'store', location: 'location', unit: 'unit', product_group: 'product group' };

export type NewProduct = { name: string; unit: string; location: string; store?: string; group?: string; barcode?: string; minStock?: number; dueDays?: number };
export type ProductPatch = { product: string; name?: string; location?: string; store?: string | null; group?: string | null; minStock?: number; dueDays?: number; addBarcode?: string };
export type NewListItem = { name: string; amount?: number; unit?: string; note?: string };
export type ListItemPatch = { id: number; amount?: number; unit?: string; note?: string | null; list?: string; done?: boolean };
export type Purchase = { itemId?: number; product?: string; amount?: number; unit?: string; totalPrice?: number; store?: string; date?: string; due?: string; note?: string };
export type Use = { product: string; amount: number | 'all'; unit?: string; wasted?: boolean };
export type RecipeInput = { recipe?: string; name?: string; servings?: number; instructions?: string; ingredients?: { product: string; amount: number; unit?: string; note?: string }[] };
export type ChoreInput = { name: string; description?: string; period: 'daily' | 'weekly' | 'monthly' | 'yearly' | 'manually'; every?: number; weekdays?: string[]; dayOfMonth?: number; start?: string };

export class Kitchen {
  private grocy: Grocy;
  private cache = new Map<string, Promise<Row[]>>();

  constructor(grocy: Grocy) {
    this.grocy = grocy;
  }

  // ---- names

  private all(entity: string): Promise<Row[]> {
    let rows = this.cache.get(entity);
    if (!rows) this.cache.set(entity, (rows = this.grocy.list(entity)));
    return rows;
  }

  private async named(kind: Kind, name: string): Promise<Row> {
    const rows = (await this.all(KINDS[kind])).filter((r) => r.active !== 0);
    const found = rows.find((r) => same(r.name, name)) ?? rows.find((r) => r.name_plural && same(r.name_plural, name));
    if (found) return found;
    throw new RuleError(`No ${LABEL[kind]} "${name}". ${rows.length ? `There is: ${quoted(rows.map((r) => r.name))}.` : 'There are none yet.'} add_name makes a new one.`);
  }

  private async product(name: string): Promise<Row> {
    const rows = (await this.all('products')).filter((p) => p.active);
    const found = rows.find((p) => same(p.name, name));
    if (found) return found;
    const words = name.toLowerCase().split(/\s+/).filter((w) => w.length > 2);
    const near = rows.filter((p) => words.some((w) => p.name.toLowerCase().includes(w))).slice(0, 8);
    throw new RuleError(`No product "${name}". ${near.length ? `Similar: ${quoted(near.map((p) => p.name))}. ` : ''}create_products makes a new one.`);
  }

  private async unitName(id: number, amount = 1): Promise<string> {
    const unit = by(await this.all('quantity_units')).get(id);
    return (amount === 1 ? unit?.name : unit?.name_plural || unit?.name) ?? '';
  }

  /** An amount in the product's stock unit. Grocy keeps all its amounts in that. */
  private async inStockUnit(product: Row, amount: number, unit?: string): Promise<{ amount: number; unitId: number }> {
    if (!unit) return { amount, unitId: product.qu_id_stock };
    const { id, name } = await this.named('unit', unit);
    if (id === product.qu_id_stock) return { amount, unitId: id };
    const conversions = await this.grocy.list('quantity_unit_conversions_resolved', `product_id=${product.id}`, `to_qu_id=${product.qu_id_stock}`);
    const factor = conversions.find((c) => c.from_qu_id === id)?.factor;
    if (!factor) throw new RuleError(`${product.name} is counted in ${await this.unitName(product.qu_id_stock, 2)}, and Grocy has no conversion from ${name}. Give the amount in ${await this.unitName(product.qu_id_stock, 2)}.`);
    return { amount: amount * factor, unitId: id };
  }

  async overview() {
    const [lists, rows, stores, locations, units, groups, config] = await Promise.all([
      this.all('shopping_lists'), this.grocy.list('shopping_list'), this.all('shopping_locations'), this.all('locations'), this.all('quantity_units'), this.all('product_groups'), this.grocy.get('/system/config'),
    ]);
    const names = (list: Row[]) => list.filter((r) => r.active !== 0).map((r) => r.name);
    return {
      shoppingLists: lists.map((l) => ({ name: l.name, toBuy: rows.filter((r) => r.shopping_list_id === l.id && !r.done).length })),
      stores: names(stores),
      locations: names(locations),
      units: names(units),
      productGroups: names(groups),
      currency: config.CURRENCY,
    };
  }

  async addName(kind: Kind, name: string, plural?: string) {
    const existing = (await this.all(KINDS[kind])).find((r) => same(r.name, name));
    if (existing) throw new RuleError(`There is already a ${LABEL[kind]} "${existing.name}".`);
    await this.grocy.create(KINDS[kind], { name: plain(name), ...(kind === 'unit' && { name_plural: plain(plural ?? name) }) });
    return { added: name };
  }

  // ---- products

  private async describe(products: Row[]) {
    const [stock, barcodes, stores, locations, groups] = await Promise.all([this.grocy.get('/stock') as Promise<Row[]>, this.all('product_barcodes'), this.all('shopping_locations'), this.all('locations'), this.all('product_groups')]);
    return Promise.all(products.map(async (p) => brief({
      name: p.name,
      inStock: round(stock.find((s) => s.product_id === p.id)?.amount ?? 0, 4),
      unit: await this.unitName(p.qu_id_stock),
      location: by(locations).get(p.location_id)?.name,
      store: by(stores).get(p.shopping_location_id)?.name,
      group: by(groups).get(p.product_group_id)?.name,
      minStock: p.min_stock_amount || null,
      dueDays: p.default_best_before_days > 0 ? p.default_best_before_days : null,
      barcodes: barcodes.filter((b) => b.product_id === p.id).map((b) => b.barcode).join(', '),
    })));
  }

  async findProducts(query?: string, barcode?: string) {
    const products = (await this.all('products')).filter((p) => p.active);
    if (barcode) {
      const known = (await this.all('product_barcodes')).find((b) => sameBarcode(b.barcode, barcode));
      if (known) return { products: await this.describe(products.filter((p) => p.id === known.product_id)) };
      // Labels a store prints itself mean something only there; the public database answers them with nonsense.
      if (isStoreCode(barcode)) return { products: [], note: 'A code printed by the store. No public database knows it.' };
      const found = await this.grocy.get(`/stock/barcodes/external-lookup/${barcode}`);
      return found?.name
        ? { products: [], publicDatabase: found.name, note: 'Not in Grocy yet. Either update_products with addBarcode, if it is a product they already have, or create_products with this barcode.' }
        : { products: [], note: 'Neither Grocy nor its product database knows this barcode.' };
    }
    const words = (query ?? '').toLowerCase().split(/\s+/).filter(Boolean);
    const found = products.filter((p) => words.every((w) => p.name.toLowerCase().includes(w))).sort((a, b) => a.name.localeCompare(b.name));
    return { products: await this.describe(found.slice(0, 60)), ...(found.length > 60 && { notShown: found.length - 60 }) };
  }

  private async checkNewBarcode(barcode: string) {
    const used = (await this.all('product_barcodes')).find((b) => sameBarcode(b.barcode, barcode));
    if (used) throw new RuleError(`Barcode ${barcode} already belongs to "${by(await this.all('products')).get(used.product_id)?.name}".`);
  }

  private async checkNewName(name: string, except?: number) {
    const taken = (await this.all('products')).find((p) => p.id !== except && same(p.name, name));
    if (taken) throw new RuleError(`There is already a product "${taken.name}"${taken.active ? '' : ' (switched off in Grocy)'}.`);
  }

  async createProducts(inputs: NewProduct[]) {
    const rows: { row: Row; barcode?: string }[] = [];
    for (const [i, p] of inputs.entries()) {
      await this.checkNewName(p.name);
      if (inputs.slice(0, i).some((q) => same(q.name, p.name))) throw new RuleError(`"${p.name}" is in this request twice.`);
      if (p.barcode) await this.checkNewBarcode(p.barcode);
      if (p.barcode && inputs.slice(0, i).some((q) => q.barcode && sameBarcode(q.barcode, p.barcode!))) throw new RuleError(`Barcode ${p.barcode} is in this request twice.`);
      const unit = (await this.named('unit', p.unit)).id;
      rows.push({
        barcode: p.barcode,
        row: {
          name: plain(p.name),
          location_id: (await this.named('location', p.location)).id,
          qu_id_stock: unit, qu_id_purchase: unit, qu_id_consume: unit, qu_id_price: unit,
          ...(p.store && { shopping_location_id: (await this.named('store', p.store)).id }),
          ...(p.group && { product_group_id: (await this.named('product_group', p.group)).id }),
          min_stock_amount: p.minStock ?? 0,
          default_best_before_days: p.dueDays ?? -1, // -1 = never; Grocy's own default makes it due the day it was bought
        },
      });
    }
    for (const { row, barcode } of rows) {
      const id = await this.grocy.create('products', row);
      if (barcode) await this.grocy.create('product_barcodes', { product_id: id, barcode });
    }
    return { created: rows.map((r) => r.row.name) };
  }

  async updateProducts(patches: ProductPatch[]) {
    const writes: { product: Row; row: Row; barcode?: string }[] = [];
    for (const p of patches) {
      const product = await this.product(p.product);
      if (p.name) await this.checkNewName(p.name, product.id);
      if (p.addBarcode) await this.checkNewBarcode(p.addBarcode);
      writes.push({
        product,
        barcode: p.addBarcode,
        row: {
          ...(p.name && { name: plain(p.name) }),
          ...(p.location && { location_id: (await this.named('location', p.location)).id }),
          ...(p.store !== undefined && { shopping_location_id: p.store && (await this.named('store', p.store)).id }),
          ...(p.group !== undefined && { product_group_id: p.group && (await this.named('product_group', p.group)).id }),
          ...(p.minStock !== undefined && { min_stock_amount: p.minStock }),
          ...(p.dueDays !== undefined && { default_best_before_days: p.dueDays }),
        },
      });
    }
    for (const { product, row, barcode } of writes) {
      if (Object.keys(row).length) await this.grocy.put(`/objects/products/${product.id}`, row);
      if (barcode) await this.grocy.create('product_barcodes', { product_id: product.id, barcode });
    }
    this.cache.clear();
    const ids = new Set(writes.map((w) => w.product.id));
    return { updated: await this.describe((await this.all('products')).filter((p) => ids.has(p.id))) };
  }

  // ---- shopping lists

  private async list(name?: string): Promise<Row> {
    if (name) return this.named('shopping_list', name);
    const lists = await this.all('shopping_lists');
    return lists.reduce((first, l) => (l.id < first.id ? l : first));
  }

  private async listItem(row: Row) {
    const product = row.product_id ? by(await this.all('products')).get(row.product_id) : null;
    const text = row.note ? fromHtml(row.note) : null;
    return brief({
      id: row.id,
      name: product ? product.name : text,
      amount: product || row.amount !== 1 ? round(row.amount, 4) : null,
      unit: product && (await this.unitName(product.qu_id_stock, row.amount)),
      note: product && text,
      store: product && by(await this.all('shopping_locations')).get(product.shopping_location_id)?.name,
      freeText: !product,
      done: Boolean(row.done),
    });
  }

  async shoppingList(name?: string, store?: string, includeDone = false) {
    const list = await this.list(name);
    const wanted = store && (await this.named('store', store)).name;
    const rows = (await this.grocy.list('shopping_list', `shopping_list_id=${list.id}`)).filter((r) => includeDone || !r.done);
    const items = await Promise.all(rows.map((r) => this.listItem(r)));
    if (!wanted) return { list: list.name, items };
    return { list: list.name, items: items.filter((i) => i.store === wanted), anyStore: items.filter((i) => !i.store), otherStores: items.filter((i) => i.store && i.store !== wanted).length };
  }

  async addToList(listName: string | undefined, inputs: NewListItem[]) {
    const list = await this.list(listName);
    const open = (await this.grocy.list('shopping_list', `shopping_list_id=${list.id}`)).filter((r) => !r.done);
    const products = (await this.all('products')).filter((p) => p.active);
    const add: Row[] = [];
    const alreadyThere: Row[] = [];
    for (const input of inputs) {
      const product = products.find((p) => same(p.name, input.name));
      if (product) {
        const twin = open.find((r) => r.product_id === product.id);
        if (twin) alreadyThere.push(twin);
        else if (!add.some((r) => r.product_id === product.id)) {
          const { amount, unitId } = await this.inStockUnit(product, input.amount ?? 1, input.unit);
          add.push({ shopping_list_id: list.id, product_id: product.id, amount, qu_id: unitId, note: input.note ? plain(input.note) : null });
        }
        continue;
      }
      const amount = input.amount !== undefined && input.unit ? `${input.amount} ${input.unit}` : '';
      const extra = [amount, input.note].filter(Boolean).join(', ');
      const text = plain(extra ? `${input.name} (${extra})` : input.name);
      const twin = open.find((r) => !r.product_id && r.note && same(fromHtml(r.note).replace(/ \(.*\)$/s, ''), plain(input.name)));
      if (twin) alreadyThere.push(twin);
      else add.push({ shopping_list_id: list.id, note: text, amount: input.unit ? 1 : (input.amount ?? 1) });
    }
    const added = [];
    for (const row of add) added.push(await this.listItem({ ...row, id: await this.grocy.create('shopping_list', row) }));
    return { list: list.name, added, ...(alreadyThere.length && { alreadyThere: await Promise.all(alreadyThere.map((r) => this.listItem(r))) }) };
  }

  private async rowsById(ids: number[]): Promise<Row[]> {
    const rows = by(await this.grocy.list('shopping_list'));
    const missing = ids.filter((id) => !rows.has(id));
    if (missing.length) throw new RuleError(`Not on any shopping list: ${missing.join(', ')}. Nothing was changed.`);
    return ids.map((id) => rows.get(id)!);
  }

  async updateList(patches: ListItemPatch[]) {
    const rows = await this.rowsById(patches.map((p) => p.id));
    const writes: Row[] = [];
    for (const [i, p] of patches.entries()) {
      const product = rows[i].product_id ? by(await this.all('products')).get(rows[i].product_id) : null;
      if (!product && p.note === null) throw new RuleError(`Item ${p.id} is free text: its note is all there is. Use remove_from_shopping_list to take it off.`);
      const change: Row = {};
      if (p.amount !== undefined && product) {
        const { amount, unitId } = await this.inStockUnit(product, p.amount, p.unit);
        Object.assign(change, { amount, qu_id: unitId });
      } else if (p.amount !== undefined) change.amount = p.amount;
      if (p.note !== undefined) change.note = p.note && plain(p.note);
      if (p.list) change.shopping_list_id = (await this.named('shopping_list', p.list)).id;
      if (p.done !== undefined) change.done = p.done ? 1 : 0;
      writes.push(change);
    }
    for (const [i, change] of writes.entries()) if (Object.keys(change).length) await this.grocy.put(`/objects/shopping_list/${rows[i].id}`, change);
    return { updated: await Promise.all(rows.map((r, i) => this.listItem({ ...r, ...writes[i] }))) };
  }

  async removeFromList(ids: number[]) {
    const rows = await this.rowsById([...new Set(ids)]);
    for (const row of rows) await this.grocy.delete(`/objects/shopping_list/${row.id}`);
    return { removed: await Promise.all(rows.map(async (r) => (await this.listItem(r)).name)) };
  }

  // ---- stock

  async buy(inputs: Purchase[]) {
    const open = (await this.grocy.list('shopping_list')).filter((r) => !r.done);
    const products = by(await this.all('products'));
    const stores = by(await this.all('shopping_locations'));
    const plans: { product: Row; body: Row; takeOff: Row[] }[] = [];
    for (const p of inputs) {
      const [item] = p.itemId === undefined ? [] : await this.rowsById([p.itemId]);
      if (!item && !p.product) throw new RuleError('Each purchase needs an itemId or a product.');
      if (item && !item.product_id && !p.product) throw new RuleError(`"${fromHtml(item.note ?? '')}" is free text, and Grocy only records purchases of products. Give the product's name along with itemId (create_products first if it is new). Nothing was recorded.`);
      const product = p.product ? await this.product(p.product) : products.get(item.product_id)!;
      if (item?.product_id && item.product_id !== product.id) throw new RuleError(`Item ${item.id} is ${products.get(item.product_id)?.name}, not ${product.name}. Nothing was recorded.`);
      const listed = item ?? open.find((r) => r.product_id === product.id);
      const { amount } = p.amount === undefined ? { amount: listed?.product_id ? listed.amount : 1 } : await this.inStockUnit(product, p.amount, p.unit);
      if (!(amount > 0)) throw new RuleError(`How much ${product.name}? Give an amount.`);
      const store = p.store ? (await this.named('store', p.store)).id : product.shopping_location_id;
      plans.push({
        product,
        takeOff: open.filter((r) => r.id === item?.id || (!item && r.product_id === product.id)),
        body: {
          amount,
          transaction_type: 'purchase',
          ...(p.totalPrice !== undefined && { price: p.totalPrice / amount }), // Grocy keeps the price of one stock unit
          ...(store && { shopping_location_id: store }),
          ...(p.date && { purchased_date: p.date }),
          best_before_date: p.due === 'never' ? NEVER : (p.due ?? dueDate(product, p.date)),
          ...(p.note && { note: plain(p.note) }),
        },
      });
    }
    const bought: Row[] = [];
    const off = new Set<number>();
    for (const { product, body, takeOff } of plans) {
      const [log]: Row[] = await this.partly(bought, () => this.grocy.post(`/stock/products/${product.id}/add`, body));
      for (const row of takeOff) if (!off.has(row.id)) await this.partly(bought, () => this.grocy.delete(`/objects/shopping_list/${row.id}`)), off.add(row.id);
      bought.push(brief({
        product: product.name,
        amount: round(body.amount, 4),
        unit: await this.unitName(product.qu_id_stock, body.amount),
        totalPrice: body.price === undefined ? null : round(body.price * body.amount),
        store: stores.get(body.shopping_location_id)?.name,
        date: log.purchased_date,
        due: due(log.best_before_date),
        takenOffList: takeOff.length > 0,
        transactionId: log.transaction_id,
      }));
    }
    return { bought };
  }

  /** Grocy can fail in the middle of several writes; then say what had been done. */
  private async partly<T>(done: Row[], write: () => Promise<T>): Promise<T> {
    try {
      return await write();
    } catch (error) {
      if (!done.length) throw error;
      const reason = error instanceof RuleError ? error.message : 'Something went wrong.';
      if (!(error instanceof RuleError)) console.error(error);
      throw new RuleError(`${reason} Before that, these were recorded: ${JSON.stringify(done)}. The rest were not.`);
    }
  }

  async use(inputs: Use[]) {
    const stock = new Map<number, number>(((await this.grocy.get('/stock')) as Row[]).map((s) => [s.product_id, s.amount]));
    const plans: { product: Row; amount: number; wasted: boolean }[] = [];
    for (const u of inputs) {
      const product = await this.product(u.product);
      const left = stock.get(product.id) ?? 0;
      const amount = u.amount === 'all' ? left : (await this.inStockUnit(product, u.amount, u.unit)).amount;
      if (!left || amount > left + 1e-9) throw new RuleError(`Grocy has ${round(left, 4)} ${await this.unitName(product.qu_id_stock, left)} of ${product.name} in stock${left ? '' : ', so buy_products has to record it first'}. Nothing was recorded.`);
      stock.set(product.id, left - amount);
      plans.push({ product, amount, wasted: Boolean(u.wasted) });
    }
    const used: Row[] = [];
    for (const { product, amount, wasted } of plans) {
      const logs: Row[] = await this.partly(used, () => this.grocy.post(`/stock/products/${product.id}/consume`, { amount, transaction_type: 'consume', spoiled: wasted }));
      used.push(brief({
        product: product.name,
        amount: round(amount, 4),
        unit: await this.unitName(product.qu_id_stock, amount),
        wasted,
        cost: round(logs.reduce((sum, l) => sum - l.amount * (l.price ?? 0), 0)) || null,
        leftInStock: round(stock.get(product.id)!, 4),
        transactionId: logs[0]?.transaction_id,
      }));
    }
    return { used };
  }

  async stock(query?: string, dueWithinDays?: number) {
    const [stock, volatile] = await Promise.all([this.grocy.get('/stock') as Promise<Row[]>, this.grocy.get(`/stock/volatile?due_soon_days=${dueWithinDays ?? 5}`)]);
    const text = query?.toLowerCase();
    const ids = (rows: Row[]) => new Set(rows.map((r) => r.product_id ?? r.id));
    const [soon, over, expired] = [ids(volatile.due_products), ids(volatile.overdue_products), ids(volatile.expired_products)];
    const locations = by(await this.all('locations'));
    const rows = stock
      .filter((s) => (!text || s.product.name.toLowerCase().includes(text)) && (dueWithinDays === undefined || soon.has(s.product_id) || over.has(s.product_id) || expired.has(s.product_id)))
      .sort((a, b) => String(a.best_before_date).localeCompare(b.best_before_date));
    return {
      inStock: await Promise.all(rows.map(async (s) => brief({
        product: s.product.name,
        amount: round(s.amount, 4),
        unit: await this.unitName(s.product.qu_id_stock, s.amount),
        location: locations.get(s.product.location_id)?.name,
        value: round(s.value) || null,
        due: due(s.best_before_date),
        status: expired.has(s.product_id) ? 'expired' : over.has(s.product_id) ? 'overdue' : soon.has(s.product_id) ? 'due soon' : null,
      }))),
      ...(volatile.missing_products.length && { belowMinimum: volatile.missing_products.map((m: Row) => ({ product: m.name, missing: round(m.amount_missing, 4) })) }),
    };
  }

  async history(days: number, product?: string, store?: string, wastedOnly = false) {
    const since = new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
    const wanted = product?.toLowerCase();
    const storeId = store && (await this.named('store', store)).id;
    const products = by(await this.all('products'));
    const stores = by(await this.all('shopping_locations'));
    const rows = (await this.grocy.list('stock_log', 'undone=0', `row_created_timestamp>=${since}`))
      .map((r) => ({ ...r, name: products.get(r.product_id)?.name ?? '(deleted product)', date: r.transaction_type === 'purchase' ? r.purchased_date : r.used_date }) as Row)
      .filter((r) => ['purchase', 'consume'].includes(r.transaction_type) && r.date >= since && (!wanted || r.name.toLowerCase().includes(wanted)) && (!storeId || r.shopping_location_id === storeId));
    const cost = (list: Row[]) => round(list.reduce((sum, r) => sum + Math.abs(r.amount) * (r.price ?? 0), 0));
    const bought = rows.filter((r) => r.transaction_type === 'purchase');
    const wasted = rows.filter((r) => r.transaction_type === 'consume' && r.spoiled);
    const shown = (wastedOnly ? wasted : rows).sort((a, b) => String(b.date).localeCompare(a.date) || b.id - a.id);
    return {
      since,
      totals: { purchases: bought.length, spent: cost(bought), withoutPrice: bought.filter((r) => !r.price).length, wasted: wasted.length, wastedCost: cost(wasted) },
      entries: await Promise.all(shown.slice(0, 200).map(async (r) => brief({
        what: r.transaction_type === 'purchase' ? 'bought' : r.spoiled ? 'wasted' : 'used',
        product: r.name,
        amount: round(Math.abs(r.amount), 4),
        unit: products.has(r.product_id) ? await this.unitName(products.get(r.product_id)!.qu_id_stock, Math.abs(r.amount)) : null,
        cost: r.price ? cost([r]) : null,
        store: stores.get(r.shopping_location_id)?.name,
        date: r.date,
        recorded: r.row_created_timestamp,
        transactionId: r.transaction_id,
      }))),
      ...(shown.length > 200 && { notShown: shown.length - 200 }),
    };
  }

  async undo(transactionId?: string, choreExecutionId?: number) {
    if (transactionId) await this.grocy.post(`/stock/transactions/${transactionId}/undo`);
    if (choreExecutionId) await this.grocy.post(`/chores/executions/${choreExecutionId}/undo`);
    return { undone: true };
  }

  // ---- recipes

  private async recipe(name: string): Promise<Row> {
    const rows = (await this.all('recipes')).filter((r) => r.type === 'normal'); // the rest are the meal plan's own copies
    const found = rows.find((r) => same(r.name, name));
    if (found) return found;
    throw new RuleError(`No recipe "${name}". ${rows.length ? `There is: ${quoted(rows.slice(0, 60).map((r) => r.name))}.` : 'There are none yet.'}`);
  }

  async recipes(name?: string) {
    if (!name) {
      const fulfilment = new Map(((await this.grocy.get('/recipes/fulfillment')) as Row[]).map((f) => [f.recipe_id, f]));
      return {
        recipes: (await this.all('recipes')).filter((r) => r.type === 'normal').map((r) => {
          const f = fulfilment.get(r.id);
          return brief({ name: r.name, servings: r.desired_servings, canCookNow: Boolean(f?.need_fulfilled), missingProducts: f?.missing_products_count || null, cost: round(f?.costs ?? 0) || null });
        }),
      };
    }
    const recipe = await this.recipe(name);
    return brief({ name: recipe.name, servings: recipe.desired_servings, instructions: fromHtml(recipe.description ?? ''), ingredients: await this.ingredients(recipe.id) });
  }

  private async ingredients(recipeId: number) {
    const products = by(await this.all('products'));
    const rows = await this.grocy.list('recipes_pos_resolved', `recipe_id=${recipeId}`);
    return Promise.all(rows.map(async (r) => brief({
      product: r.product_name,
      amount: round(r.recipe_amount, 4),
      unit: await this.unitName(products.get(r.product_id)?.qu_id_stock, r.recipe_amount),
      note: r.note && fromHtml(r.note),
      inStock: round(r.stock_amount, 4),
      missing: round(r.missing_amount, 4) || null,
      onShoppingList: r.amount_on_shopping_list ? round(r.amount_on_shopping_list, 4) : null,
    })));
  }

  async saveRecipe(input: RecipeInput) {
    const recipe = input.recipe ? await this.recipe(input.recipe) : null;
    if (!recipe && !input.name) throw new RuleError('A new recipe needs a name.');
    const twin = input.name && (await this.all('recipes')).find((r) => r.type === 'normal' && r.id !== recipe?.id && same(r.name, input.name!));
    if (twin) throw new RuleError(`There is already a recipe "${twin.name}". To change it, give its name as recipe.`);
    const lines: Row[] = [];
    const problems: string[] = [];
    for (const i of input.ingredients ?? []) {
      try {
        const product = await this.product(i.product);
        const { amount, unitId } = await this.inStockUnit(product, i.amount, i.unit);
        lines.push({ product_id: product.id, amount, qu_id: unitId, note: i.note ? plain(i.note) : null });
      } catch (error) {
        if (!(error instanceof RuleError)) throw error;
        problems.push(error.message);
      }
    }
    if (problems.length) throw new RuleError(`Nothing was saved. ${problems.join(' ')}`);
    const row = {
      ...(input.name && { name: plain(input.name) }),
      ...(input.servings && { base_servings: input.servings, desired_servings: input.servings }),
      ...(input.instructions !== undefined && { description: toHtml(input.instructions) }),
    };
    const id = recipe ? recipe.id : await this.grocy.create('recipes', row);
    if (recipe && Object.keys(row).length) await this.grocy.put(`/objects/recipes/${id}`, row);
    if (input.ingredients) {
      const old = recipe ? await this.grocy.list('recipes_pos', `recipe_id=${id}`) : [];
      for (const line of lines) await this.grocy.create('recipes_pos', { recipe_id: id, ...line });
      for (const { id: pos } of old) await this.grocy.delete(`/objects/recipes_pos/${pos}`);
    }
    this.cache.clear();
    return this.recipes(input.name ? plain(input.name) : recipe!.name);
  }

  private async scaled(name: string, servings?: number): Promise<Row> {
    const recipe = await this.recipe(name);
    if (servings && servings !== recipe.desired_servings) await this.grocy.put(`/objects/recipes/${recipe.id}`, { desired_servings: servings });
    return recipe;
  }

  async shopForRecipe(name: string, servings?: number) {
    const recipe = await this.scaled(name, servings);
    const before = by(await this.grocy.list('shopping_list'));
    await this.grocy.post(`/recipes/${recipe.id}/add-not-fulfilled-products-to-shoppinglist`);
    const changed = (await this.grocy.list('shopping_list')).filter((r) => before.get(r.id)?.amount !== r.amount);
    return { recipe: recipe.name, putOnList: await Promise.all(changed.map((r) => this.listItem(r))) };
  }

  async cook(name: string, servings?: number) {
    const recipe = await this.scaled(name, servings);
    const ingredients = await this.ingredients(recipe.id);
    if (!ingredients.some((i) => i.inStock)) throw new RuleError(`None of the ingredients of ${recipe.name} is in stock, so there is nothing to take out.`);
    await this.grocy.post(`/recipes/${recipe.id}/consume`);
    const missing = ingredients.filter((i) => i.missing);
    return {
      cooked: recipe.name,
      takenFromStock: ingredients.filter((i) => i.inStock).map((i) => ({ product: i.product, amount: Math.min(i.amount, i.inStock), unit: i.unit })),
      ...(missing.length && { notEnoughInStock: missing.map((i) => ({ product: i.product, missing: i.missing, unit: i.unit })) }),
    };
  }

  // ---- chores

  async chores() {
    const rows: Row[] = await this.grocy.get('/chores');
    const now = new Date().toISOString().replace('T', ' ');
    return {
      now: now.slice(0, 16),
      chores: rows
        .map((c) => brief({ name: c.chore_name, lastDone: c.last_tracked_time, next: c.next_estimated_execution_time, overdue: Boolean(c.next_estimated_execution_time) && c.next_estimated_execution_time < now, assignedTo: c.next_execution_assigned_user?.display_name }))
        .sort((a, b) => String(a.next ?? '9').localeCompare(String(b.next ?? '9'))),
    };
  }

  async trackChores(inputs: { chore: string; when?: string; skipped?: boolean }[]) {
    const chores = (await this.all('chores')).filter((c) => c.active);
    const found = inputs.map((i) => {
      const chore = chores.find((c) => same(c.name, i.chore));
      if (!chore) throw new RuleError(`No chore "${i.chore}". ${chores.length ? `There is: ${quoted(chores.map((c) => c.name))}.` : 'There are none yet.'} Nothing was recorded.`);
      return chore;
    });
    const tracked: Row[] = [];
    for (const [i, { when, skipped }] of inputs.entries()) {
      const log: Row = await this.partly(tracked, () => this.grocy.post(`/chores/${found[i].id}/execute`, { ...(when && { tracked_time: when }), skipped: Boolean(skipped) }));
      tracked.push(brief({ chore: found[i].name, at: log.tracked_time, skipped: Boolean(log.skipped), choreExecutionId: log.id }));
    }
    return { tracked };
  }

  async createChore(c: ChoreInput) {
    if ((await this.all('chores')).some((x) => same(x.name, c.name))) throw new RuleError(`There is already a chore "${c.name}".`);
    if (c.period === 'weekly' && !c.weekdays?.length) throw new RuleError('A weekly chore needs weekdays.');
    if (c.period === 'monthly' && !c.dayOfMonth) throw new RuleError('A monthly chore needs dayOfMonth.');
    await this.grocy.create('chores', {
      name: plain(c.name),
      ...(c.description && { description: plain(c.description) }),
      period_type: c.period,
      period_interval: c.every ?? 1,
      ...(c.period === 'weekly' && { period_config: c.weekdays!.join(',') }),
      ...(c.period === 'monthly' && { period_days: c.dayOfMonth }),
      start_date: `${c.start ?? new Date().toISOString().slice(0, 10)} 00:00:00`,
      assignment_type: 'no-assignment',
    });
    return this.chores();
  }
}

const due = (date: string) => (date === NEVER ? 'never' : date);

/** From the product's default. 0 is how Grocy says "not set"; taken literally the product is overdue tomorrow. */
function dueDate(product: Row, bought?: string): string {
  const days = product.default_best_before_days;
  if (days <= 0) return NEVER;
  return new Date(Date.parse(bought ?? new Date().toISOString().slice(0, 10)) + days * 86_400_000).toISOString().slice(0, 10);
}

/** UPC-A is EAN-13 without its leading zero. */
const sameBarcode = (a: string, b: string) => a.replace(/^0+/, '') === b.replace(/^0+/, '');
/** GS1 prefixes 02, 04 and 20-29: numbers a store gives out itself. */
const isStoreCode = (code: string) => (code.length === 12 ? /^[24]/ : /^(02|04|2)/).test(code);
