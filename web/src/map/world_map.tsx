import { useEffect, useRef, useState } from "react";
import { Application, Assets, Container, Graphics, Sprite, type Texture } from "pixi.js";
import { skillArt, skills, tileSize, worldSize, type BotView, type Point, type WorldView } from "../../../shared/protocol.js";

import { drawWorkEffect } from "./work_effects.js";

const mapWidth=worldSize*tileSize;
const groundTextures=["grass","grass_alt","grass_shade","river","bridge","path"];
const objectTextures=["hall","shelter","tree","pine","berries","bush","stump","field","field_dry","field_growing","field_ripe"];
const botTextures=[...new Set(skills.flatMap(skill=>[0,1,2].map(frame=>skillArt(skill)+"_"+frame)))];

function visualBotPosition(bot: BotView, time: number) {
  const movement=bot.movement;
  if (!movement) return bot.position;
  const progress=Math.max(0,Math.min(movement.path.length-1,(time-movement.startedAt)/movement.stepMs));
  const current=movement.path[Math.floor(progress)];
  const next=movement.path[Math.min(movement.path.length-1,Math.floor(progress)+1)];
  const fraction=progress-Math.floor(progress);
  return {x:current.x+(next.x-current.x)*fraction,y:current.y+(next.y-current.y)*fraction};
}

function spaceOutBotsOnTheSameTile(bots: BotView[]): Map<string, Point> {
  const botsByTile = new Map<number, BotView[]>();
  for (const bot of bots) {
    if (bot.movement) continue;
    const key = bot.position.y * worldSize + bot.position.x;
    const waiting = botsByTile.get(key) ?? [];
    waiting.push(bot);
    botsByTile.set(key, waiting);
  }

  const offsets = new Map<string, Point>();
  const botsPerRow = 5;
  for (const waiting of botsByTile.values()) {
    if (waiting.length < 2) continue;
    waiting.forEach((bot, index) => {
      const row = Math.floor(index / botsPerRow);
      const botsInRow = Math.min(botsPerRow, waiting.length - row * botsPerRow);
      const column = index % botsPerRow;
      offsets.set(bot.id, { x: (column - (botsInRow - 1) / 2) * 18, y: row * 22 });
    });
  }
  return offsets;
}

function positionBubble(sprite: Point, occupied: Point[], visibleWidth: number): Point {
  const width = Math.min(135, visibleWidth * 0.29) * mapWidth / visibleWidth;
  const rowHeight = 38 * mapWidth / visibleWidth;
  const x = Math.min(mapWidth - width / 2 - 4, Math.max(width / 2 + 4, sprite.x));
  const aboveBot = Math.max(rowHeight + 4, sprite.y - 22);
  let y = aboveBot;
  while (y > rowHeight && occupied.some(other => Math.abs(other.x - x) < width && Math.abs(other.y - y) < rowHeight)) {
    y -= rowHeight;
  }
  if (y <= rowHeight) {
    y = aboveBot + rowHeight;
    while (occupied.some(other => Math.abs(other.x - x) < width && Math.abs(other.y - y) < rowHeight)) y += rowHeight;
  }
  return { x, y };
}

export function WorldMap({world,selected,onSelect}: {world: WorldView;selected: string;onSelect:(id:string)=>void}) {
  const host=useRef<HTMLDivElement>(null);
  const bubbleLayer = useRef<HTMLDivElement>(null);
  const state=useRef({world,selected,onSelect});
  const [error,setError]=useState("");
  const [ready,setReady]=useState(false);
  state.current={world,selected,onSelect};
  useEffect(()=>{
    const app=new Application();
    let cancelled=false;
    let initialized=false;
    async function openMap() {
      await app.init({width:mapWidth,height:mapWidth,preference:"webgl",antialias:false,background:0x98a66d});
      initialized=true;
      if (cancelled || !host.current) {app.destroy(true,{children:true});return;}
      app.canvas.setAttribute("aria-label","Live 40 by 40 colony map");
      host.current.replaceChildren(app.canvas);
      const textures=new Map<string,Texture>();
      await Promise.all([...groundTextures,...objectTextures,...botTextures].map(async name=>{
        const texture=await Assets.load<Texture>("/sprites/"+name+".png");
        texture.source.scaleMode="nearest";
        textures.set(name,texture);
      }));
      if (cancelled) return;

      const ground=new Container();
      const plants=new Container();
      const actors=new Container();
      const route=new Graphics();
      const selection=new Graphics();
      const workEffects = new Graphics();
      const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
      actors.sortableChildren=true;
      app.stage.addChild(ground,route,plants,selection,actors,workEffects);
      const people=new Map<string,Sprite>();
      const bubbles = new Map<string, HTMLDivElement>();
      const layer = bubbleLayer.current;
      let lastTiles: WorldView["tiles"] | undefined;
      let lastBots: WorldView["bots"] | undefined;
      let botOffsets = new Map<string, Point>();
      let drawnRoute="";
      const textureFor=(name:string)=>textures.get(name)!;
      const put=(container:Container,name:string,x:number,y:number,anchorX=0,anchorY=0,scale=1)=>{
        const sprite=new Sprite(textureFor(name));
        sprite.anchor.set(anchorX,anchorY);
        sprite.position.set(x,y);
        sprite.scale.set(scale);
        container.addChild(sprite);
        return sprite;
      };
      function showMap(current: WorldView, time: number) {
        ground.removeChildren().forEach(node=>node.destroy());
        plants.removeChildren().forEach(node=>node.destroy());
        const objects: {name:string;x:number;y:number;scale?:number;tint?:number}[]=[];
        current.tiles.forEach((tile,index)=>{
          const x=index%worldSize,y=Math.floor(index/worldSize),px=x*tileSize,py=y*tileSize;
          const variant=(x*13+y*17+Math.floor(y/4))%13;
          const terrain=tile.ground==="grass" ? (variant>8?"grass_alt":variant<2?"grass_shade":"grass") : tile.ground;
          put(ground,terrain,px,py);
          if (tile.field) {
            const field = tile.field;
            const sprite=field.readyAt===undefined ? (field.fertility<48?"field_dry":"field") : field.readyAt<=time?"field_ripe":"field_growing";
            put(ground,sprite,px,py);
          }
          if (tile.tree!==undefined) objects.push({name:tile.tree?(variant%3===0?"pine":"tree"):"stump",x:px+8,y:py+13});
          if (tile.berries!==undefined) objects.push({name:tile.berries?"berries":"bush",x:px+8,y:py+13});
          if (tile.building) objects.push({name:tile.building === "hall" ? "hall" : "shelter",x:px+8,y:py+13,
            scale:tile.building === "hall" ? 0.9 : 0.63,
            tint:tile.building === "school" ? 0xe4c9ff : tile.building === "workshop" ? 0xffd585 : undefined});
        });
        objects.sort((a,b)=>a.y-b.y).forEach(object=>{
          const sprite = put(plants,object.name,object.x,object.y,0.5,0.9,object.scale);
          if (object.tint !== undefined) sprite.tint = object.tint;
        });
      }
      let cropDeadlines: number[]=[];
      let lastRipe=0;
      let gardens = new Map<number, number[]>();
      let firstFrame=true;
      app.ticker.add(()=>{
        const {world:current,selected:chosen}=state.current;
        const time=current.time+Math.max(0,Date.now()-current.serverTime);
        // A crop can ripen visually from its deadline without rebuilding the terrain every frame.
        if (lastTiles !== current.tiles) {
          cropDeadlines = current.tiles.flatMap(tile => tile.field?.readyAt ?? []);
          gardens = new Map();
          current.tiles.forEach((tile, index) => {
            const home = tile.field?.home;
            if (home === undefined) return;
            const members = gardens.get(home) ?? [];
            members.push(index);
            gardens.set(home, members);
          });
        }
        const ripe=cropDeadlines.filter(deadline=>deadline<=time).length;
        if (lastTiles!==current.tiles || ripe!==lastRipe) {showMap(current,time);lastTiles=current.tiles;lastRipe=ripe;}
        if (lastBots !== current.bots) {
          botOffsets = spaceOutBotsOnTheSameTile(current.bots);
          lastBots = current.bots;
        }
        const active=new Set(current.bots.map(bot=>bot.id));
        const occupiedBubbles: Point[] = [];
        const mapDisplayWidth = layer?.clientWidth || mapWidth;
        for (const [id,sprite] of people) if (!active.has(id)) {sprite.destroy();people.delete(id);}
        for (const [id, element] of bubbles) if (!active.has(id)) { element.remove(); bubbles.delete(id); }
        workEffects.clear();
        for (const bot of current.bots) {
          let sprite=people.get(bot.id);
          if (!sprite) {
            sprite=put(actors,skillArt(bot.skill)+"_0",0,0,0.5,0.91);
            sprite.eventMode="static";
            sprite.cursor="pointer";
            sprite.on("pointertap",()=>state.current.onSelect(bot.id));
            people.set(bot.id,sprite);
          }
          const next=visualBotPosition(bot,time);
          const walking=bot.movement&&time<bot.movement.startedAt+(bot.movement.path.length-1)*bot.movement.stepMs;
          const frame=walking?Math.floor(time/115)%3:0;
          sprite.texture=textureFor(skillArt(bot.skill)+"_"+frame);
          sprite.tint=bot.skill === "fisher" ? 0xbce9ff : bot.skill === "toolmaker" ? 0xffd4a1 : 0xffffff;
          const offset = botOffsets.get(bot.id);
          sprite.x=Math.round(next.x*tileSize+8+(offset?.x ?? 0));
          sprite.y=Math.round(next.y*tileSize+13+(offset?.y ?? 0));
          sprite.zIndex=sprite.y;
          const work = bot.workEffect;
          const activeWork = work && work.until > time && work.at <= time ? work : undefined;
          if (activeWork) drawWorkEffect(workEffects, activeWork, time, reducedMotion.matches);
          const bubble = activeWork ?? bot.bubble;
          let element = bubbles.get(bot.id);
          if (bubble && bubble.until > time && layer) {
            if (!element) {
              element = document.createElement("div");
              bubbles.set(bot.id, element);
              layer.append(element);
            }
            const style = activeWork ? "work " + activeWork.kind : bubble.kind;
            const key = style + ":" + bubble.at + ":" + bubble.text;
            if (element.dataset.bubble !== key) {
              element.dataset.bubble = key;
              element.className = "bot-bubble " + style;
              element.textContent = bubble.text;
            }
            const point = positionBubble(sprite, occupiedBubbles, mapDisplayWidth);
            occupiedBubbles.push(point);
            element.style.left = point.x / mapWidth * 100 + "%";
            element.style.top = point.y / mapWidth * 100 + "%";
            element.style.zIndex = chosen === bot.id ? "2" : "1";
          } else if (element) {
            element.remove();
            bubbles.delete(bot.id);
          }
        }
        const bot=current.bots.find(bot=>bot.id===chosen);
        const visiblePath=bot?.movement?.path;
        const routeKey=chosen+":"+(bot?.movement?.startedAt??"");
        if (routeKey!==drawnRoute) {
          drawnRoute=routeKey;
          route.clear();
          if (visiblePath) {
            visiblePath.forEach((point,index)=>{
              const x=point.x*tileSize+8,y=point.y*tileSize+9;
              if (index===0) route.moveTo(x,y); else route.lineTo(x,y);
            });
            route.stroke({color:0xf0d792,width:2,alpha:.85});
          }
        }
        selection.clear();
        const home = bot?.growth?.home;
        if (home) {
          const homeTile = home.y * worldSize + home.x;
          for (const index of gardens.get(homeTile) ?? []) {
            selection.rect(index % worldSize * tileSize + 1, Math.floor(index / worldSize) * tileSize + 1, tileSize - 2, tileSize - 2)
              .stroke({ color: 0xffedaa, width: 1, alpha: 0.85 });
          }
        }
        const sprite=people.get(chosen);
        if (sprite) selection.ellipse(sprite.x,sprite.y-1,12,6).stroke({color:0xffedaa,width:1.5});
        if (firstFrame) {firstFrame=false;app.canvas.dataset.rendered="true";setReady(true);}
      });
    }
    void openMap().catch(()=>{if(!cancelled)setError("The map needs a browser with WebGL support.");});
    return ()=>{cancelled=true;bubbleLayer.current?.replaceChildren();if(initialized) app.destroy(true,{children:true});};
  },[]);
  return <div className="map"><div ref={host}/><div className="bot-bubbles" ref={bubbleLayer} aria-hidden="true"/>{(!ready||error)&&<p className="map_status">{error||"Loading the colony map…"}</p>}</div>;
}
