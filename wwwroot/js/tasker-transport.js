(function(root){
    'use strict';
    function createTaskerTransport(deps){
        var node=null,generation=0;
        return {selectNode:function(id){node=id||null;generation++;},context:function(){return {nodeId:node,generation:generation};},isCurrent:function(c){return c.nodeId===node&&c.generation===generation;},request:function(op,opts){return deps.send(node,op,opts);}};
    }
    if(typeof module!=='undefined')module.exports={createTaskerTransport:createTaskerTransport};
    if(typeof document==='undefined')return;
    var nativeFetch=root.fetch.bind(root),transport=createTaskerTransport({send:nativeFetch}),details=new Map(),connections=[],taskLists=new Map(),runtimeCursors=new Map();
    function current(){return transport.context().nodeId;}
    function status(text){var el=document.getElementById('bridgeStatus');if(el)el.textContent=text;}
    function reply(data){return new Response(JSON.stringify(data),{headers:{'Content-Type':'application/json'}});}
    function pending(){try{return JSON.parse(localStorage.getItem('bridge-commands')||'[]');}catch(e){return [];}}
    function remember(command){var all=pending().filter(function(c){return c.id!==command.id;});all.push(command);localStorage.setItem('bridge-commands',JSON.stringify(all.slice(-100)));}
    function forget(id){localStorage.setItem('bridge-commands',JSON.stringify(pending().filter(function(c){return c.id!==id;})));}
    async function recover(command){
        try{var response=await nativeFetch('/bridge-local/'+encodeURIComponent(command.nodeId)+'/api/operations/'+encodeURIComponent(command.id),{headers:{'X-Bridge-Local':'1'}});
            if(!response.ok)return null;var op=await response.json();
            if(op.state==='succeeded'||op.state==='failed'){forget(command.id);return new Response(op.result,{status:op.status,headers:{'Content-Type':'application/json'}});}
        }catch(e){}return null;
    }
    async function waitOperation(command,context){
        for(var n=0;n<1800;n++){
            await new Promise(function(resolve){setTimeout(resolve,1000);});
            if(!transport.isCurrent(context))throw new DOMException('Node changed','AbortError');
            var response=await nativeFetch('/bridge-local/'+encodeURIComponent(command.nodeId)+'/api/operations/'+encodeURIComponent(command.id),{headers:{'X-Bridge-Local':'1'}});
            if(!response.ok)throw new Error('Connection lost during operation. Use Check commands after reconnecting.');
            var op=await response.json();if(op.state==='succeeded'||op.state==='failed'){forget(command.id);return new Response(op.result,{status:op.status,headers:{'Content-Type':'application/json'}});}
            if(op.result)root.dispatchEvent(new CustomEvent('bridge-operation-progress',{detail:{path:command.path,text:op.result}}));
            if(op.state==='outcome_unknown')break;
        }
        return new Response(JSON.stringify({ok:false,error:'Operation outcome is unknown. Use Check commands after reconnecting.'}),{status:202});
    }
    async function api(path,options){
        var ctx=transport.context();
        var mutation=options&&options.method&&options.method!=='GET';
        var command=mutation?{id:crypto.randomUUID(),nodeId:ctx.nodeId,path:path.split('?')[0],at:Date.now()}:null;
        if(command)remember(command);
        var response;
        try{
            response=await nativeFetch('/bridge-local/'+encodeURIComponent(ctx.nodeId)+'/api/'+path,Object.assign({},options,{headers:Object.assign({},options&&options.headers,{'X-Bridge-Local':'1'},command?{'X-Request-ID':command.id}:{})}));
            if(command){var text=await response.text();response=new Response(text,{status:response.status,headers:response.headers});if(response.status===202&&JSON.parse(text).operation_id)response=await waitOperation(command,ctx);else if(response.status<500&&response.status!==202)forget(command.id);else if(response.status>=500){var confirmed=await recover(command);if(confirmed)response=confirmed;}}
        }catch(e){
            if(!command)throw e;
            response=await recover(command);
            if(!response)response=new Response(JSON.stringify({ok:false,code:'outcome_unknown',request_id:command.id,error:'Command result is unknown. Reconnect to check its status; do not repeat it.'}),{status:202,headers:{'Content-Type':'application/json'}});
        }
        if(!transport.isCurrent(ctx))throw new DOMException('Node changed','AbortError');
        ['json','text'].forEach(function(name){var read=response[name].bind(response);response[name]=async function(){var data=await read();if(!transport.isCurrent(ctx))throw new DOMException('Node changed','AbortError');
            var parsed=name==='json'?data:(function(){try{return JSON.parse(data);}catch(e){return null;}})();
            if(command&&parsed&&parsed._revision&&options.body){var changed=JSON.parse(options.body);if(root.taskDraft&&root.taskDraft.id===changed.id)root.taskDraft._revision=parsed._revision;var row=(root.schedules||[]).find(function(r){return r.id===changed.id;});if(row)row._revision=parsed._revision;}
            return data;};});
        var reason='';if(!response.ok){try{reason=(await response.clone().json()).error||'';}catch(e){}}
        status(response.status===202?'Command outcome pending':response.ok?'Connected · '+new Date().toLocaleTimeString():'Offline · '+(reason||'HTTP '+response.status));
        return response;
    }
    async function detail(id){
        var response=await api('tasker/detail?id='+encodeURIComponent(id));
        var data=await response.json();if(!response.ok)throw new Error(data.error||'Cannot read task');
        details.set(id,data);return data;
    }
    async function readList(nodeId, state){
        async function getPage(path){
            var response=await nativeFetch('/bridge-local/'+encodeURIComponent(nodeId)+'/api/'+path,{headers:{'X-Bridge-Local':'1'}});
            var page=await response.json();
            if(!response.ok)throw new Error(page.error||'HTTP '+response.status);
            return page;
        }
        if(state.items&&state.cursor){
            var more=false;
            do{var page=await getPage('changes?cursor='+encodeURIComponent(state.cursor));
                if(page.reset_required){state.items=null;state.cursor=null;break;}
                page.items.forEach(function(change){if(change.kind==='delete')state.items.delete(change.id);else state.items.set(change.task.id,change.task);});
                state.cursor=page.next_cursor;more=page.has_more;
            }while(more);
        }
        if(!state.items){
            var collected=new Map(),cursor=null,baseline=null;
            do{var page=await getPage('tasks?limit=500'+(cursor?'&cursor='+encodeURIComponent(cursor):''));
                page.items.forEach(function(row){collected.set(row.id,row);});cursor=page.next_cursor;if(!baseline)baseline=page.change_cursor;
            }while(cursor);
            state.items=collected;state.cursor=baseline;
        }
        return Array.from(state.items.values());
    }
    async function nodeResources(id) {
        var response = id
            ? await nativeFetch('/bridge-local/'+encodeURIComponent(id)+'/api/tasker/resources', {headers:{'X-Bridge-Local':'1'}})
            : await nativeFetch('/tasker/resources');
        if (!response.ok) throw new Error('HTTP '+response.status);
        return response.json();
    }
    async function listTasks(nodeId){
        if(!nodeId){
            var response=await nativeFetch('/tasker/list');
            if(!response.ok)throw new Error('HTTP '+response.status);
            return response.json();
        }
        var state=taskLists.get(nodeId);
        if(!state){state={items:null,cursor:null,pending:null};taskLists.set(nodeId,state);}
        if(!state.pending)state.pending=readList(nodeId,state).finally(function(){state.pending=null;});
        var rows=await state.pending;
        if(taskLists.get(nodeId)!==state)return listTasks(nodeId);
        return rows.map(function(row){return Object.assign({},row);});
    }
    async function remoteFetch(url,options){
        var context=transport.context();
        if(!current()){
            var local=await nativeFetch(url,options);
            if(!transport.isCurrent(context))throw new DOMException('Node changed','AbortError');
            ['json','text'].forEach(function(name){var read=local[name].bind(local);local[name]=async function(){var value=await read();if(!transport.isCurrent(context))throw new DOMException('Node changed','AbortError');return value;};});
            return local;
        }
        if(!url.startsWith('/tasker/'))throw new Error('This operation is unavailable on a remote node');
        var path=url.slice(8),name=path.split('?')[0];
        if(name==='instances'||name==='queue'){
            var id=new URLSearchParams(path.split('?')[1]).get('id'),key=name+':'+id,cursor=runtimeCursors.get(key)||'';
            var response=await api('tasks/'+encodeURIComponent(id)+'/'+name+'?limit=100'+(cursor?'&cursor='+encodeURIComponent(cursor):''));
            var page=await response.json();if(!response.ok)return reply([]);
            setTimeout(function(){
                if(!transport.isCurrent(context)||root.selectedId!==id)return;
                var card=document.getElementById(name==='queue'?'queueCard':'instancesCard');if(!card)return;
                var old=card.querySelector('.br-runtime-pages');if(old)old.remove();
                if(!cursor&&!page.next_cursor)return;
                var controls=document.createElement('div');controls.className='br-runtime-pages';
                function button(label,next){var b=document.createElement('button');b.className='btn sm';b.textContent=label;b.onclick=function(){if(!transport.isCurrent(context))return;runtimeCursors.set(key,next);b.disabled=true;b.textContent='Loading…';};controls.appendChild(b);}
                if(cursor)button('First page','');if(page.next_cursor)button('Next 100',page.next_cursor);card.appendChild(controls);
            },0);
            return reply(page.items);
        }
        if(name==='pick'){var params=new URLSearchParams(path.split('?')[1]);var chosen=await root.TaskerFiles.open({mode:params.get('mode'),start:params.get('start')});if(!transport.isCurrent(context))throw new DOMException('Node changed','AbortError');return reply({ok:true,path:chosen||''});}
        if(name==='list'){
            var items=await listTasks(context.nodeId);
            if(!transport.isCurrent(context))throw new DOMException('Node changed','AbortError');
            var selected=items.find(function(row){return row.id===root.selectedId;});
            if(selected&&!root.formDirty){var cachedSelected=details.get(selected.id);if(!cachedSelected||cachedSelected._revision!==selected._revision)await detail(selected.id);}
            if(!transport.isCurrent(context))throw new DOMException('Node changed','AbortError');
            items.forEach(function(row){var cached=details.get(row.id);if(cached&&cached._revision===row._revision)Object.assign(row,cached,{status:row.status,runs_total:row.runs_total,runs_success:row.runs_success});});
            status('Connected · '+new Date().toLocaleTimeString());
            return reply(items);
        }
        var opts=Object.assign({},options);
        if(opts.body){var body=JSON.parse(opts.body);if(name==='save'&&!body.id){delete body._revision;delete body.edit_version;}if(body.id&&['save','delete','payload'].includes(name)){
            var saved=(root.taskDraft&&root.taskDraft.id===body.id?root.taskDraft:null)||details.get(body.id)||(root.schedules||[]).find(function(row){return row.id===body.id;});
            if(!body._revision&&saved)body._revision=saved._revision;
        }opts.body=JSON.stringify(body);}
        var result=await api('tasker/'+path,opts);
        if(opts.method&&opts.method!=='GET'&&result.ok&&opts.body){var changed=JSON.parse(opts.body);if(transport.isCurrent(context)&&changed.id)details.delete(changed.id);taskLists.delete(context.nodeId);}
        return result;
    }
    var confirmingSwitch=false;
    async function switchNode(id, taskId){
        var selector=document.getElementById('bridgeNode');
        id=id||null;
        if(id===current())return true;
        if(confirmingSwitch)return false;
        if (typeof root.saveDetailChanges === 'function') {
            const editor = document.querySelector('#detailBody :is(#inlineSchedule,#settingsForm,#payloadEditor,#basPayload)');
            const saving = root.saveDetailChanges(editor);
            if (saving && !(await saving)) { selector.value=current()||''; return false; }
        }
        if(root.formDirty){
            confirmingSwitch=true;
            try{
                selector.value=current()||'';
                root.Dialog._buttons([{label:'Save',cls:'primary',val:'save'},{label:'Discard',val:'discard'},{label:'Stay',val:'stay'}]);
                var choice=await root.Dialog._open('⇄','Unsaved changes','Save the task before switching nodes?','alert');
                if(choice==='save'){await root.saveSchedule(root.selectedId);if(root.formDirty)return false;}
                else if(choice!=='discard')return false;
            }finally{confirmingSwitch=false;}
        }
        if(typeof root.closeSseOutput==='function')root.closeSseOutput();
        if(root.RemoteOutput){root.RemoteOutput.stop();root.RemoteOutput.setTask(null);}
        if(typeof root.closeSse==='function')root.closeSse();
        if(typeof root.stopProcStatsPoll==='function')root.stopProcStatsPoll();
        if(typeof root.clearOutputPoll==='function')root.clearOutputPoll();
        transport.selectNode(id);details.clear();
        selector.value=id||'';
        if(root.resetPayloadEditor)root.resetPayloadEditor();
        runtimeCursors.clear();
        root.dispatchEvent(new CustomEvent('bridge-node-changed'));
        root.selectedId=null;root.selectedIds=new Set();root.taskDraft=null;root.formDirty=false;root.schedules=[];
        root._formBaseline={};root._detailSeq=(root._detailSeq||0)+1;
        if(root.resetTaskerNode)root.resetTaskerNode();
        document.body.dataset.remote=id?'true':'false';
        var header=document.getElementById('detailHeader');if(header)header.style.display='none';
        document.getElementById('detailBody').textContent=id?'Connecting to '+(root.TaskerBridge.connection()||{}).name+'…':'';status(id?'Connecting…':'Local');
        var context=transport.context();
        try{
            await root.loadList(!taskId);
            return transport.isCurrent(context);
        }catch(e){if(transport.isCurrent(context)){status('Offline · '+e.message);var body=document.getElementById('detailBody');body.textContent='Cannot load tasks from the selected server. '+e.message;}}
        return false;
    }
    function addConnectionOption(selector,connection){
        var option=document.createElement('option');option.value=connection.id;option.textContent=connection.name;
        var create=selector.querySelector?selector.querySelector('option[value="__new__"]'):null;
        var next=Array.from(selector.options||[]).find(function(item){
            return item.value&&item.value!=='__new__'&&connection.name.localeCompare(item.textContent,undefined,{sensitivity:'base'})<0;
        })||create;
        if(next)selector.insertBefore(option,next);else selector.appendChild(option);
    }
    async function selectNode(){
        var selector=document.getElementById('bridgeNode'),id=selector.value;
        if(id!=='__new__'){await switchNode(id);return;}
        await connectNode();
    }
    async function connectNode(){
        var selector=document.getElementById('bridgeNode');
        selector.value=current()||'';
        var connection=await root.TaskerConnection.open();if(!connection)return;
        connections.push(connection);addConnectionOption(selector,connection);
        root.dispatchEvent(new CustomEvent('bridge-connections-changed'));
        await switchNode(connection.id);
    }
    async function recoverPending(){
        var commands=pending().filter(function(c){return c.nodeId===current();});
        if(!commands.length){root.Dialog.alert('No commands awaiting confirmation');return;}
        var messages=[];
        for(var command of commands){var response=await recover(command);messages.push(command.path+' · '+(response?(response.ok?'completed':'failed'):'outcome unknown; do not repeat automatically'));}
        root.Dialog.alert(messages.join('\n'),'Command outcomes');
    }
    document.addEventListener('DOMContentLoaded',async function(){
        var selector=document.getElementById('bridgeNode');if(!selector)return;
        selector.addEventListener('change',selectNode);
        try{connections=await (await nativeFetch('/bridge-local/connections',{headers:{'X-Bridge-Local':'1'}})).json();
            connections.forEach(function(c){addConnectionOption(selector,c);});
        }catch(e){status('Connections unavailable');}
        root.dispatchEvent(new CustomEvent('bridge-connections-changed'));
    });
    root.TaskerBridge={fetch:remoteFetch,remote:function(){return !!current();},context:transport.context,isCurrent:transport.isCurrent,
        detail:detail,api:api,connection:function(){return connections.find(function(c){return c.id===current();});},status:status,recoverPending:recoverPending,
        connections:function(){return connections.slice();},listTasks:listTasks,nodeResources:nodeResources,switchNode:switchNode,connectNode:connectNode,
        lastSelected:function(id){var key='bridge-selected:'+current();if(id!==undefined)localStorage.setItem(key,id);return localStorage.getItem(key);}};
})(typeof window!=='undefined'?window:globalThis);
