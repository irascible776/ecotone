import { useEffect, useState } from "react";
import { type WorldMessage, type WorldView } from "../../../shared/protocol.js";

export function useLiveWorld(worldId: string) {
  const [world,setWorld]=useState<WorldView>();
  const [connected,setConnected]=useState(false);
  useEffect(()=>{
    let current: WorldView | undefined;
    let socket: WebSocket | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let stopped=false;
    function connect() {
      const url=new URL("/live",location.href);
      url.searchParams.set("world", worldId);
      url.protocol=location.protocol==="https:"?"wss:":"ws:";
      socket=new WebSocket(url);
      socket.onmessage=(event)=>{
        const message=JSON.parse(event.data) as WorldMessage;
        if (message.type==="snapshot") current=message.world;
        else {
          if (!current) return;
          if (current.revision!==message.baseRevision) {socket?.close();return;}
          const {tiles:changed,...update}=message.world;
          const tiles=changed.length?[...current.tiles]:current.tiles;
          for (const [index,tile] of changed) tiles[index]=tile;
          current={...current,...update,tiles};
        }
        setConnected(true);
        setWorld(current);
      };
      socket.onclose=()=>{
        setConnected(false);
        if (!stopped) retry=setTimeout(connect,1250);
      };
      socket.onerror=()=>socket?.close();
    }
    connect();
    return ()=>{stopped=true;clearTimeout(retry);if(socket){socket.onclose=null;socket.close();}};
  },[worldId]);
  return {world,connected};
}
