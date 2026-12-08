import { worldSize, type Point } from "../shared/protocol.js";
import { tileIndex, tilePoint, type World } from "./world.js";

function traceReachableTiles(world: World, start: number, target?: number, blocked?: number): Int16Array {
  const previousTile = new Int16Array(world.tiles.length).fill(-1);
  const queue = [start];
  previousTile[start] = start;
  for (let cursor = 0; cursor < queue.length; cursor++) {
    const index = queue[cursor];
    if (index === target) break;
    const {x,y} = tilePoint(index);
    for (const [dx,dy] of [[1,0],[0,1],[-1,0],[0,-1]]) {
      const nx=x+dx, ny=y+dy;
      if (nx<0 || ny<0 || nx>=worldSize || ny>=worldSize) continue;
      const next = tileIndex(nx,ny), tile = world.tiles[next];
      if (next === blocked || previousTile[next] !== -1 || tile.ground === "river" || tile.building) continue;
      previousTile[next]=index;
      queue.push(next);
    }
  }
  return previousTile;
}

export function reachableTiles(world: World, origin: Point): Int16Array {
  return traceReachableTiles(world, tileIndex(origin.x, origin.y));
}

const routesFromHall = new WeakMap<World["tiles"], Int16Array>();

export function clearRouteCache(world: World): void {
  routesFromHall.delete(world.tiles);
}

export function reachableFromHall(world: World, blocked?: number): Int16Array {
  if (blocked !== undefined) return traceReachableTiles(world, world.hall, undefined, blocked);
  let routes = routesFromHall.get(world.tiles);
  if (!routes) {
    routes = traceReachableTiles(world, world.hall);
    routesFromHall.set(world.tiles, routes);
  }
  return routes;
}

export function routeThroughReachableTiles(previousTile: Int16Array, start: number, target: number): Point[] | undefined {
  if (previousTile[target] === undefined || previousTile[target] === -1) return;
  const route = [tilePoint(target)];
  let previous = target;
  while (previous !== start) {
    previous = previousTile[previous];
    route.push(tilePoint(previous));
  }
  return route.reverse();
}

export function findRoute(world: World, origin: Point, target: number): Point[] | undefined {
  const start = tileIndex(origin.x, origin.y);
  return routeThroughReachableTiles(traceReachableTiles(world, start, target), start, target);
}

export function currentBotPosition(position: Point, movement: { path: Point[]; startedAt: number; stepMs: number } | undefined, now: number): Point {
  if (!movement) return position;
  return movement.path[Math.max(0,Math.min(movement.path.length-1,Math.floor((now-movement.startedAt)/movement.stepMs)))];
}
