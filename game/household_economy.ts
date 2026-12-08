import type { ToolKind } from '../shared/protocol.js';
import { homeId, residentsOf, stockForHome } from './household_stock.js';
import { gameDay } from './settings.js';
import type { Bot, World } from './world.js';

export type HouseholdWallet = { coins: number; bait: number; triedRod?: boolean; tools: Record<ToolKind, number>; workshop?: number };
export type ToolOrder = {
  id: string; buyer: number; tool: ToolKind; coins: number; wood: number; openedAt: number;
  status: 'pending' | 'filled' | 'canceled'; maker?: number;
};
export type Economy = {
  wallets: Record<number, HouseholdWallet>; treasury: number; marketFood: number; school?: number;
  orders: ToolOrder[]; nextOrderId: number; fish: Record<number, { stock: number; updatedAt: number }>;
};

export const prices = {
  rod: { coins: 3, wood: 2 }, plough: { coins: 4, wood: 3 }, shelter: 2, school: 2, workshop: 2,
  buyFood: 2, sellFood: 1,
};
export const emptyWallet = (): HouseholdWallet => ({ coins: 0, bait: 0, tools: { rod: 0, plough: 0 } });

export function initializeEconomy(world: World): Economy {
  if (world.economy) return world.economy;
  const economy: Economy = { wallets: {}, treasury: 48, marketFood: 0, orders: [], nextOrderId: 1, fish: {} };
  for (const home of new Set(world.bots.map(bot => homeId(world, bot)))) economy.wallets[home] = { ...emptyWallet(), coins: 8 };
  return world.economy = economy;
}

export function walletFor(world: World, home: number): HouseholdWallet {
  return initializeEconomy(world).wallets[home] ??= emptyWallet();
}

export function moveFamilyCoins(world: World, to: number, sources: number[]): void {
  const destination = walletFor(world, to);
  for (const source of sources) {
    if (source === to) continue;
    const wallet = walletFor(world, source);
    const contribution = Math.min(3, Math.max(0, wallet.coins - residentsOf(world, source).length));
    wallet.coins -= contribution;
    destination.coins += contribution;
  }
}

export function payBuildingFee(world: World, bot: Bot, price: number): boolean {
  const wallet = walletFor(world, homeId(world, bot));
  if (wallet.coins < price) return false;
  wallet.coins -= price;
  initializeEconomy(world).treasury += price;
  return true;
}

export function placeToolOrder(world: World, buyer: number, tool: ToolKind): ToolOrder | undefined {
  const economy = initializeEconomy(world);
  const wallet = walletFor(world, buyer);
  const pantry = stockForHome(world, buyer);
  const price = prices[tool];
  const existing = economy.orders.find(order => order.buyer === buyer && order.tool === tool && order.status === 'pending');
  if (existing) return existing;
  if (wallet.tools[tool] || wallet.coins < price.coins || pantry.wood < price.wood) return;
  wallet.coins -= price.coins;
  pantry.wood -= price.wood;
  const order: ToolOrder = { id: 'tool-' + economy.nextOrderId++, buyer, tool, ...price, openedAt: world.time, status: 'pending' };
  economy.orders.push(order);
  return order;
}

export function fulfillToolOrder(world: World, id: string, maker: number): ToolOrder | undefined {
  const order = initializeEconomy(world).orders.find(entry => entry.id === id);
  if (!order || order.status !== 'pending') return;
  walletFor(world, order.buyer).tools[order.tool]++;
  walletFor(world, maker).coins += order.coins;
  order.status = 'filled';
  order.maker = maker;
  return order;
}

export function expireToolOrders(world: World): void {
  const economy = initializeEconomy(world);
  for (const order of economy.orders) {
    if (order.status !== 'pending' || world.time - order.openedAt < 2 * gameDay) continue;
    walletFor(world, order.buyer).coins += order.coins;
    stockForHome(world, order.buyer).wood += order.wood;
    order.status = 'canceled';
  }
  economy.orders = economy.orders.filter(order => order.status === 'pending' || world.time - order.openedAt < 8 * gameDay);
}
