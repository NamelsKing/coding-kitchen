import {access,constants,stat} from 'node:fs/promises';
import {join} from 'node:path';
export type ExecutableLookup=(name:string)=>Promise<string|null>;
/** Discovery only: never run a candidate or read its configuration. */
export async function findExecutable(name:string):Promise<string|null>{
  for(const folder of (process.env.PATH??'').split(process.platform==='win32'?';':':')){
    if(!folder)continue;const path=join(folder,name);
    for(const candidate of process.platform==='win32'?[path,...(process.env.PATHEXT??'.EXE;.CMD;.BAT').split(';').map(ext=>path+ext.toLowerCase())]:[path]){
      try{await access(candidate,constants.X_OK);if((await stat(candidate)).isFile())return candidate;}catch{}
    }
  }
  return null;
}
