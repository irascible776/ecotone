import { useEffect, useState } from "react";
import { applyWorldUpdate, type WorldMessage, type WorldView } from "../../../shared/protocol.js";

const staleSocketMs = 6_000;

export function useLiveWorld(worldId: string) {
  const [world,setWorld]=useState<WorldView>();
  const [connected,setConnected]=useState(false);
  useEffect(()=>{
    let current: WorldView | undefined;
    let socket: WebSocket | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let lastMessageAt = Date.now();
    let staleForced = false;
    let stopped=false;
    function connect() {
      const url=new URL("/live",location.href);
      url.searchParams.set("world", worldId);
      url.protocol=location.protocol==="https:"?"wss:":"ws:";
      lastMessageAt = Date.now();
      staleForced = false;
      socket=new WebSocket(url);
      socket.onmessage=(event)=>{
        lastMessageAt = Date.now();
        const message=JSON.parse(event.data) as WorldMessage;
        if (message.type==="keepalive") {
          setConnected(true);
          return;
        }
        if (message.type==="snapshot") current=message.world;
        else {
          if (!current) return;
          if (current.revision!==message.baseRevision) {socket?.close();return;}
          current = applyWorldUpdate(current, message.world);
        }
        setConnected(true);
        setWorld(current);
      };
      socket.onclose=()=>{
        setConnected(false);
        if (!stopped) retry=setTimeout(connect, staleForced ? 250 : 1250);
      };
      socket.onerror=()=>socket?.close();
    }
    const watchdog = setInterval(() => {
      if (stopped || !socket || socket.readyState !== WebSocket.OPEN) return;
      if (Date.now() - lastMessageAt < staleSocketMs) return;
      staleForced = true;
      setConnected(false);
      socket.close();
    }, 1000);
    connect();
    return ()=>{
      stopped=true;
      clearInterval(watchdog);
      clearTimeout(retry);
      if(socket){socket.onclose=null;socket.close();}
    };
  },[worldId]);
  return {world,connected};
}
