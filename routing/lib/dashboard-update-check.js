'use strict';
const fs = require('node:fs');
const path = require('node:path');
const {execFile} = require('node:child_process');

function runGit(repo, args) {
    return new Promise((resolve,reject) => execFile('git',args,{
        cwd:repo, encoding:'utf8', windowsHide:true, timeout:18000,
        env:{...process.env,GIT_TERMINAL_PROMPT:'0',GCM_INTERACTIVE:'Never'},
    },(error,out)=>error ? reject(error) : resolve(out.trim())));
}

function createUpdateCheck({repo=path.resolve(__dirname,'../..'),git=runGit,now=Date.now,
    hasGit=()=>fs.existsSync(path.join(repo,'.git')), httpUpdate=()=>require('../../tools/http-update')}={}) {
    let pending, cache, generation=0;
    async function inspect() {
        if (!hasGit()) {
            const http=httpUpdate();
            const local=http.localVersion()?.sha;
            const valid=s=>typeof s==='string' && /^[a-f0-9]{40}$/i.test(s);
            if (!valid(local)) throw new Error('unknown version');
            const remote=await http.remoteSha();
            if (!valid(remote)) throw new Error('unknown revision');
            return {method:'http',branch:http.BRANCH,local:local.slice(0,8),remote:remote.slice(0,8),
                revision:remote,behind:null,upToDate:local===remote};
        }
        const branch=await git(repo,['rev-parse','--abbrev-ref','HEAD']);
        if (!branch || branch==='HEAD' || branch.startsWith('-')) throw new Error('no branch');
        const ref=`refs/remotes/origin/${branch}`;
        await git(repo,['fetch','--quiet','--no-tags','--no-recurse-submodules','origin',`refs/heads/${branch}:${ref}`]);
        const [local,revision,counts]=await Promise.all([
            git(repo,['rev-parse','HEAD']), git(repo,['rev-parse',ref]),
            git(repo,['rev-list','--left-right','--count',`HEAD...${ref}`]),
        ]);
        const [ahead,behind]=counts.split(/\s+/).map(Number);
        if (![ahead,behind].every(Number.isSafeInteger)) throw new Error('invalid remote history');
        return {method:'git',branch,local:local.slice(0,8),remote:revision.slice(0,8),revision,
            behind,ahead,upToDate:behind===0,diverged:ahead>0 && behind>0};
    }
    function check(force=false) {
        if (pending) return pending;
        if (!force && cache && now()<cache.until) return Promise.resolve(cache.result);
        const version=generation;
        pending=inspect().then(data=>({status:200,data}),()=>({status:503,data:{error:'Не удалось проверить версию хаба. Проверьте сеть и доступ к источнику обновлений.'}}))
            .then(result=>{
                if (version===generation) cache={result,until:now()+(result.status===200?15:2)*60000};
                return result;
            }).finally(()=>{ if (version===generation) pending=null; });
        return pending;
    }
    return {check,invalidate(){generation++;cache=null;pending=null;}};
}
module.exports={createUpdateCheck};
