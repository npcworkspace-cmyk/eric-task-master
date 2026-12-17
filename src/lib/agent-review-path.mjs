// Discover only the proposed IDs. The same receipt audit as an explicit path
// must still check every command, read, page and intervening transition.
export function inferReadPath(commands,finalId) {
  const path=[];
  if(!commands.length || commands.length>48 || commands[0].commandId!=='open-page' ||
      commands.at(-1).commandId!==finalId) return;
  for(const {commandId,status,envelope} of commands){
    if(status!=='confirmed' || !envelope || typeof commandId!=='string' || !commandId)return;
    const payload=envelope.payload;
    if(envelope.kind!=='batch')continue;
    if(!Array.isArray(payload?.actions) || payload.actions.length!==1 || !payload.actions[0])return;
    const [action]=payload.actions;
    if(action.type==='click'){
      if(!action.guardLink || action.effect!==false || path.length>=3 || path.at(-1)===null)return;
      path.push(null);
    }else if(action.type==='read'){
      if(!path.length || action.effect!==false || action.target?.role!=='heading')return;
      path[path.length-1]=commandId;
    }else if(commandId!=='open-page' && !['hover','scroll'].includes(action.type))return;
  }
  if(path.at(-1)===finalId && new Set(path).size===path.length)return path;
}
