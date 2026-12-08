const WebSocket = require('ws')
const md5 = require('md5');
var Mutex = require('async-mutex').Mutex;
const { Worker } = require('worker_threads');

module.exports = class LoServer{
    constructor(){
        this.server = new WebSocket.Server({ noServer: true });
        this.packMap = new Map();
        this.info = {tmPack:Date.now(), lockMap:new Map(), interWorker:null, intervalRunning:false, kickCount:0, noLoginCloseCount:0, dbFailCount:0, dbError:''};
        this.create();
    }

    create() {
        
        var server = this.server;
        var pack = null;
        mCommon.log("==================START==================", true);

        server.on('connection', client => {

            client.session = mCommon.randString(32);
            client.isLogin = false;
            client.openAt = Date.now(); 
            client.on('message', message => {
                try {
					pack = JSON.parse(message);
					
                    switch(pack.type){
                        case mCommon.pk.loginRequest:
                            this.onLoginRequest(client, pack);
                            break;
                        case mCommon.pk.setMasterRequest:
                            this.onSetMasterRequest(client, pack);
                            break;
                        case mCommon.pk.resetMasterRequest:
                            this.onResetMasterRequest(client, pack);
                            break;
                        case mCommon.pk.onMessageAck:
                            this.onMessageAck(client, pack);
                            break;
                        case mCommon.pk.onMessageRequest:
                            this.onMessageRequest(client, pack);
                            break;
                        case mCommon.pk.metricsPing:
                            this.onMetricsPing(client);
                            break;
                        default:break;
                    }
                } catch(e){
                    let who = client.member ? `mb_uid=${client.member.mb_uid}` : `session=${client.session}`;
                    mCommon.log(`<OnMessage> ${who} error=${mCommon.brief(e)}`, true);
                }

            });
            
            client.on('close', (code) => {
                if(client.member && !client.serverClosed)
                    mCommon.log(`<Close> category=${client.member.category} mb_uid=${client.member.mb_uid} code=${code}`, true);
                this.onClientClosed(client, code);
            });

            client.on('error', (error)=>{
                let who = client.member ? `mb_uid=${client.member.mb_uid}` : `session=${client.session}`;
                mCommon.log(`<Error> ${who} error=${mCommon.brief(error)}`, true);
            });
        });
        

        this.createWorker();
        // this.intervalProc();
        
    }

    createWorker(){
        this.info.interWorker = new Worker('./helpers/worker.js')
        this.info.interWorker.on('message', (message) => {
            mCommon.log(`[createWorker] onMessage`, true);
            
            setTimeout(async () => {
                await this.intervalProc();
            }, 10000);
        });
        this.info.interWorker.on('exit', (value) => {
            mCommon.log(`[createWorker] End worker`, true);
        });

        try{
            let args = {type:"proc"}
            let msg = JSON.stringify(args); 
            this.info.interWorker.postMessage(msg); 
        } catch(error) {
            mCommon.log(`[createWorker] error : ${error}`);
        }
    }

    shutdownClients(clients, reason){
        for(let client of clients){
            if(reason){
                client.isLogin = false;
                if(client.member && !client.kickLogged){
                    client.kickLogged = true;
                    this.info.kickCount++;
                    mCommon.log(`<Kick> category=${client.member.category} mb_uid=${client.member.mb_uid} sess_id=${client.member.sess_id} reason=${reason}`, true);
                }
            } else {
                this.info.noLoginCloseCount++;
            }
            client.serverClosed = true;
            try {
                client.close();
            } catch (err) {
                mCommon.log(`<Close> error=${mCommon.brief(err)}`, true);
            }
        }
    }

    async intervalProc(){

        var server = this.server;
        setInterval(async () => {
            if(this.info.intervalRunning)
                return;
            this.info.intervalRunning = true;
            try {
                await this.intervalOnce(server);
            } catch (err) {
                this.info.dbFailCount++;
                this.info.dbError = mCommon.brief(err);
            } finally {
                this.info.intervalRunning = false;
            }
        }, 30000);

    }

    async intervalOnce(server){
        let tmNow = Date.now();
        let summarize = false;

        if(tmNow - this.info.tmPack > 60000){
            this.info.tmPack = tmNow;
            summarize = true;
            try {
                await this.procPackMap();
            } catch (err) {
                mCommon.log(`<Pack> error=${mCommon.brief(err)}`, true);
            }
        }

        let loginClients = [];
        let quietClients = [];
        let pingKicks = [];

        for(let client of server.clients) {
            if(tmNow - client.openAt < 10000)
                continue;
            if(client.readyState === WebSocket.CLOSING || client.readyState === WebSocket.CLOSED)
                continue;

            if(client.isLogin && client.member){
                if(tmNow - client.member.updated > 300000)
                    pingKicks.push(client);
                else
                    loginClients.push(client);
            } else {
                quietClients.push(client);
            }
        }

        this.shutdownClients(pingKicks, 'no_ping');
        this.shutdownClients(quietClients, null);

        let byCat = new Map();
        for(let client of loginClients) {
            let cat = client.member.category;
            let arr = byCat.get(cat);
            if(!arr){
                arr = [];
                byCat.set(cat, arr);
            }
            arr.push(client);
        }

        for(let [cat, clientArr] of byCat) {
            let sessIds = [];
            for(let client of clientArr)
                sessIds.push(client.member.sess_id);

            let arrSess = null;
            try {
                arrSess = await gModel.sess.getByIds(cat, sessIds);
            } catch (err) {
                this.info.dbFailCount++;
                this.info.dbError = mCommon.brief(err);
                continue;
            }
            if(!Array.isArray(arrSess)){
                this.info.dbFailCount++;
                this.info.dbError = 'getByIds returned no rows';
                continue;
            }

            let sessGone = [];
            let sessStale = [];
            for(let client of clientArr) {
                if(!client.isLogin || !client.member || client.readyState !== WebSocket.OPEN)
                    continue;

                let clientSess = null;
                for(let sess of arrSess) {
                    if(sess.sess_id === client.member.sess_id){
                        clientSess = sess;
                        break;
                    }
                }

                if(!clientSess){
                    sessGone.push(client);
                } else {
                    let tmLast = new Date(clientSess.sess_time_last).getTime();
                    if(tmNow - tmLast > 300000)
                        sessStale.push(client);
                }
            }
            this.shutdownClients(sessGone, 'sess_gone');
            this.shutdownClients(sessStale, 'sess_stale');
        }

        if(summarize){
            let line = `<Interval> online=${server.clients.size} kick=${this.info.kickCount} noLoginClose=${this.info.noLoginCloseCount} dbFail=${this.info.dbFailCount}`;
            if(this.info.dbFailCount && this.info.dbError)
                line += ` dbError=${this.info.dbError}`;
            mCommon.log(line, true);
            this.info.kickCount = 0;
            this.info.noLoginCloseCount = 0;
            this.info.dbFailCount = 0;
            this.info.dbError = '';
        }
    }


    async onClientClosed(client, closeCode){
        if(!client.member)
            return;
        
        if(closeCode != 1006){
            this.clearPackMap(client);
        }

        let uid = client.member.mb_uid;
        let result = mCommon.def.STATUS_FAIL;
        let code = mCommon.def.CODE_OUT;

        let resArgs = {result:result, code:code, masterId:uid, masterApp:client.member.category};
        let objPack = mCommon.makePack(mCommon.pk.masterStateChanged, resArgs);
        let sendMsg = JSON.stringify(objPack);
        this.sendMsgToSlave(objPack.id, sendMsg, client.member.category, uid, false);

    }

    safeSend(client, msg){
        try {
            client.send(msg);
        } catch (err) {
            let who = client && client.member ? client.member.mb_uid : (client ? client.session : '');
            mCommon.log(`<Send> mb_uid=${who} error=${mCommon.brief(err)}`, true);
        }
    }

    async sendMsgToSlave(msgId, msg, masterCat, masterId, save=false){
            
        var clients = this.server.clients;

        for(let client of clients){
            if(client.readyState !== WebSocket.OPEN)
                continue;
            if(!client.isLogin)
                continue;

            let i = 0;
            let master = null;
            while (i < client.member.masters.length) {
                master = client.member.masters[i];

                if(master.id === masterId && master.cat === masterCat){
                    if(save){
                        this.pushPackMap(client, msgId, msg);
                    }
    
                    this.safeSend(client, msg);
                    break;
                } else i++;
            }
        }
    }

    async onMetricsPing(client){
        if(!client.member)
            return;
        
        client.member.updated = Date.now();
        
        let args = {t: mCommon.tmStamp(Date.now())};
        let objPack = mCommon.makePack(mCommon.pk.metricsPong, args);
        let sendMsg = JSON.stringify(objPack);
        this.safeSend(client, sendMsg);
    }

    
    async onLoginRequest(client, pack){
        let args = pack.args;
        if(args.game !== undefined){
            let result = mCommon.def.STATUS_FAIL, code = mCommon.def.CODE_FAIL;

            let category = null;
            let categoryDbError = null;
            try {
                category = await gModel.category.getByName(args.game);
            } catch (err) {
                categoryDbError = err;
            }
            if(!category){
                result = mCommon.def.STATUS_FAIL;
                code = mCommon.def.CODE_STOP;
                if(categoryDbError)
                    mCommon.log(`<Login> fail category=${args.game} reason=db_error ${mCommon.brief(categoryDbError)}`, true);
                else
                    mCommon.log(`<Login> fail category=${args.game} reason=stopped`, true);
            } else {
                let sess = null;
                let sessDbError = null;
                try {
                    sess = await gModel.sess.getById(args.game, args.session);
                } catch (err) {
                    sessDbError = err;
                }
                if(sessDbError) {
                    mCommon.log(`<Login> fail category=${category.cat_name} sess_id=${args.session} reason=db_error ${mCommon.brief(sessDbError)}`, true);
                    result = mCommon.def.STATUS_FAIL;
                    code = mCommon.def.CODE_FAIL;
                } else if(!sess) {
                    mCommon.log(`<Login> fail category=${category.cat_name} sess_id=${args.session} reason=no_sess`, true);
                    result = mCommon.def.STATUS_FAIL;
                    code = mCommon.def.CODE_FAIL;
                } else if(this.isExistId(category.cat_name, sess.sess_id, sess.sess_mb_uid)) {
                    mCommon.log(`<Login> fail category=${category.cat_name} mb_uid=${sess.sess_mb_uid} sess_id=${sess.sess_id} reason=dup`, true);
                    result = mCommon.def.STATUS_FAIL;
                    code = mCommon.def.CODE_DUPL;
                } else {
                    mCommon.log(`<Login> ok category=${category.cat_name} mb_uid=${sess.sess_mb_uid} sess_id=${sess.sess_id}`, true);
                    client.isLogin = true;
                    client.member = {sess_id:sess.sess_id, sess_addr:sess.sess_pub_addr, mb_uid:sess.sess_mb_uid, category:category.cat_name, masters:[], updated:Date.now()};
                    result = mCommon.def.STATUS_SUCCESS;
                    code = mCommon.def.CODE_OK;

                    await this.createPackMap(client);
                }
            }

            let resArgs = {result:result, code:code};
            let objPack = mCommon.makePack(mCommon.pk.loginResponse, resArgs);
            let sendMsg = JSON.stringify(objPack);

            this.safeSend(client, sendMsg);

            if(client.isLogin){
                let resArgs = {result:result, code:code, masterId:client.member.mb_uid, masterApp:client.member.category};

                objPack = mCommon.makePack(mCommon.pk.masterStateChanged, resArgs);
                sendMsg = JSON.stringify(objPack);
                this.sendMsgToSlave(objPack.id, sendMsg, client.member.category, client.member.mb_uid, false);
            }

        }
    }

    async createPackMap(client){
        
        if(!mCommon.def.SAVE_PACK)
            return;

        let member = client.member;
        if(!member)
            return;

        try {

            let categoryLock = null;
            if(this.info.lockMap.has(member.category)){
                categoryLock = this.info.lockMap.get(member.category);
            } else {
                categoryLock = new Map();
                this.info.lockMap.set(member.category, categoryLock)
            }

            let memberLock = null;
            if(categoryLock.has(member.mb_uid)){
                memberLock = categoryLock.get(member.mb_uid);
            } else {
                memberLock = new Mutex();
                categoryLock.set(member.mb_uid, memberLock);
            }

            let categoryPack = null;
            if(this.packMap.has(member.category)){
                categoryPack = this.packMap.get(member.category); 
            } else{
                categoryPack = new Map();
                this.packMap.set(member.category, categoryPack);
            }

            let memberPack = null;
            if(!categoryPack.has(member.mb_uid)){
                memberPack = new Map();
                categoryPack.set(member.mb_uid, memberPack);
            } else {
                memberPack = categoryPack.get(member.mb_uid); 

                let msgs = [];
                if(memberPack.size > 0){

                    let releaseLock = null;
                    try {
                        releaseLock = await memberLock.acquire();
                            for (let [id, objPack] of memberPack) {
                                // mCommon.log(`<createPackMap> (${client.session}) mb_uid=${member.mb_uid} pack = ${objPack.delete}, ${objPack.msg}`);

                                if(!objPack.delete){
                                    // objPack.delete = true;
                                    msgs.push(`${objPack.msg}`);
                                }
                            }
                        } catch(err) {
                            mCommon.log(`<Pack> mb_uid=${member.mb_uid} error=${mCommon.brief(err)}`, true);
                        } finally {
                            releaseLock();
                        }
                }

                if(msgs.length > 0){

                    for(let msg of msgs){

                        this.safeSend(client, msg);
                    }
                }

            } 
        } catch(e){
            mCommon.log(`<Pack> mb_uid=${member.mb_uid} error=${mCommon.brief(e)}`, true);
        }

    }

    pushPackMap(client, id, msg){

        if(!mCommon.def.SAVE_PACK)
            return;

        let member = client.member;
        if(!member)
            return;

        try {

            let categoryPack = null;
            if(this.packMap.has(member.category)){
                categoryPack = this.packMap.get(member.category); 
            } else return;

            let memberPack = null;
            if(categoryPack.has(member.mb_uid)){
                memberPack = categoryPack.get(member.mb_uid); 
            } else return;

            let tmNow = Date.now();
            memberPack.set(id, {msg:msg, time:tmNow, delete:false});

        } catch(e){
            mCommon.log(`<pushPackMap> (${client.session}) mb_uid=${member.mb_uid} error : ${e}`, true);
        }
    }

    popPackMap(client, id){

        if(!mCommon.def.SAVE_PACK)
            return;

        let member = client.member;
        if(!member)
            return;

        try {

            let categoryPack = null;
            if(this.packMap.has(member.category)){
                categoryPack = this.packMap.get(member.category); 
            } else return;

            let memberPack = null;
            if(categoryPack.has(member.mb_uid)){
                memberPack = categoryPack.get(member.mb_uid); 
            } else return;

            // mCommon.log(`<popPackMap> (${client.session}) mb_uid=${member.mb_uid} id=${id}`);

            let objPack = memberPack.get(id);
            if(objPack){
                objPack.delete = true;
                // mCommon.log(`<popPackMap> (${client.session}) objPack = ${JSON.stringify(objPack)}`);
            }
            
        } catch(e){
            mCommon.log(`<popPackMap> (${client.session}) mb_uid=${member.mb_uid} error : ${e}`, true);
        }
    }

    async clearPackMap(client){

        if(!mCommon.def.SAVE_PACK)
            return;
        function clearPack(memberPack){
            for (let [id, objPack] of memberPack) {
                objPack.delete = true;
            }
        }

        let member = client.member;
        if(!member)
            return;

        try {

            let categoryPack = null;
            if(this.packMap.has(member.category)){
                categoryPack = this.packMap.get(member.category); 
            } else return;

            let memberPack = null;
            if(categoryPack.has(member.mb_uid)){
                memberPack = categoryPack.get(member.mb_uid); 
            } else return;

            if(memberPack.size < 1)
                return;

            let memberLock = this.getMemberLock(member.category, member.mb_uid);

            if(memberLock){
                let releaseLock = null;
                try {
                        releaseLock = await memberLock.acquire();
                        clearPack(memberPack);
                    } catch(err) {
                        mCommon.log(`<Pack> mb_uid=${member.mb_uid} error=${mCommon.brief(err)}`, true);
                    } finally {
                        releaseLock();
                    }
            } else {
                clearPack(memberPack);
            }

        } catch(e){
            mCommon.log(`<clearPackMap> (${client.session}) mb_uid=${member.mb_uid} error : ${e}`, true);
        }
    }

    async procPackMap(){

        if(!mCommon.def.SAVE_PACK)
            return;

        function procPack(memberPack){
            let info = {total:0, delete:0};
            try {

                let deleteIds = [];
                for (let [pid, objPack] of memberPack) {

                    // mCommon.log(`<procPackMap> pack = ${JSON.stringify(objPack)}`);
                    info.total ++;

                    if(objPack.delete){
                        deleteIds.push(pid);
                        info.delete ++;
                    }
                    else if(tmNow - objPack.time > 180000){
                        deleteIds.push(pid);
                        info.delete ++;
                    }
                }
                if(deleteIds.length > 0){
                    for(let pid of deleteIds){
                        memberPack.delete(pid);
                    }
                }
            } catch(e){
                mCommon.log(`<procPackMap> error : ${e}`, true);
            }
            return info;
        }

        let tmNow = Date.now();
        let sumInfo = {total:0, delete:0};
        for (let [cid, categoryPack] of this.packMap) {
            for (let [mid, memberPack] of categoryPack) {
                let info = null;
                let memberLock = this.getMemberLock(cid, mid);
                if(memberLock){
                    let releaseLock = null;
                    try {
                            releaseLock = await memberLock.acquire();
                            info = procPack(memberPack);
                            sumInfo.total += info.total;
                            sumInfo.delete += info.delete;
                        } catch(err) {
                            mCommon.log(`<Pack> error=${mCommon.brief(err)}`, true);
                        } finally {
                            releaseLock();
                        }
                } else {
                    info = procPack(memberPack);
                    sumInfo.total += info.total;
                    sumInfo.delete += info.delete;

                }
            }    
        }
        mCommon.log(`<procPackMap> total = ${sumInfo.total}, delete = ${sumInfo.delete}`, true);
        
    }

    getMemberLock(category, mb_uid){
        
        let memberLock = null;
        let categoryLock = this.info.lockMap.get(category);
        if(categoryLock)
            memberLock = categoryLock.get(mb_uid);
        return memberLock;
    }

    async onSetMasterRequest(client, pack){
        let args = pack.args;

        let result = mCommon.def.STATUS_FAIL, code = mCommon.def.CODE_FAIL;
        let resArgs = {masterId:"", masterApp:""};

        let masterMember = null;
        if(!client.isLogin){
            result = mCommon.def.STATUS_FAIL;
            code = mCommon.def.CODE_OUT;
        } else if(args.masterId !== undefined){
            args.masterId = args.masterId.trim();

            let masterCat = client.member.category
            if(args.masterApp !== undefined && args.masterApp.length > 0)
                masterCat = args.masterApp;

            let member = null;
            let memberDbError = null;
            try {
                member = await gModel.member.getByUid(masterCat, args.masterId);
            } catch (err) {
                memberDbError = err;
            }
            if(masterCat === client.member.category && args.masterId === client.member.mb_uid){
                result = mCommon.def.STATUS_FAIL;
                code = mCommon.def.CODE_ERROR;   //no master
                mCommon.log(`<SetMaster> category=${client.member.category} mb_uid=${client.member.mb_uid} master=${masterCat}:${args.masterId} reason=self`, true);
            } else if(memberDbError){
                result = mCommon.def.STATUS_FAIL;
                code = mCommon.def.CODE_ERROR;   //no master
                mCommon.log(`<SetMaster> category=${client.member.category} mb_uid=${client.member.mb_uid} master=${masterCat}:${args.masterId} reason=db_error ${mCommon.brief(memberDbError)}`, true);
            } else if(!member){
                result = mCommon.def.STATUS_FAIL;
                code = mCommon.def.CODE_ERROR;   //no master
                mCommon.log(`<SetMaster> category=${client.member.category} mb_uid=${client.member.mb_uid} master=${masterCat}:${args.masterId} reason=not_found`, true);
            } else {
                let bNeedSet = false;
                masterMember = this.getExistMember(masterCat, args.masterId);
                if(masterMember === null) {
                    result = mCommon.def.STATUS_FAIL;
                    code = mCommon.def.CODE_OUT;
                    bNeedSet = true;
                }
                else if(masterMember.masters.length > 0){   //If already follow others, pass
                    let i = 0;
                    let master = null;
                    let bDupl = false;
                    while (i < masterMember.masters.length) {
                        master = masterMember.masters[i];
                        if (master.id === client.member.mb_uid && master.cat === client.member.category) {
                            bDupl = true;
                            break;
                        } else i++;
                    }

                    if(bDupl){
                        result = mCommon.def.STATUS_FAIL;
                        code = mCommon.def.CODE_INVALID;
                        mCommon.log(`<SetMaster> category=${client.member.category} mb_uid=${client.member.mb_uid} master=${masterCat}:${args.masterId} reason=invalid`, true);
                    } else {
                        bNeedSet = true;
                        result = mCommon.def.STATUS_SUCCESS;
                        code = mCommon.def.CODE_OK;
                    }
                } else {
                    bNeedSet = true;
                    result = mCommon.def.STATUS_SUCCESS;
                    code = mCommon.def.CODE_OK;
                }

                if(bNeedSet){

                    let bExist = false;
                    let i = 0;
                    let master = null;
                    while (i < client.member.masters.length) {
                        master = client.member.masters[i];
                        if (master.id === args.masterId && master.cat === masterCat) {
                            // client.member.masters.splice(i, 1);     //delete 1 item
                            bExist = true;
                            break;
                        } else i++;
                    }
                    if(!bExist){
                        client.member.masters.push({"id":args.masterId, "cat":masterCat});
                    }
                    resArgs.masterId = args.masterId;
                    resArgs.masterApp = masterCat;
                }
            }
        }
        resArgs.result = result
        resArgs.code = code;
        
        let objPack = mCommon.makePack(mCommon.pk.setMasterResponse, resArgs);
        let sendMsg = JSON.stringify(objPack);

        this.safeSend(client, sendMsg);
    }
    
    async onResetMasterRequest(client, pack){
        let args = pack.args;
        let result = mCommon.def.STATUS_FAIL, code = mCommon.def.CODE_FAIL;

        if(!client.isLogin){
            result = mCommon.def.STATUS_FAIL;
            code = mCommon.def.CODE_OUT;
        } else if(args.masterId !== undefined){
            args.masterId = args.masterId.trim();
            if(args.masterId.length < 1 && (args.masterApp === undefined || args.masterApp.length == 0)){
                client.member.masters = [];
                result = mCommon.def.STATUS_SUCCESS;
                code = mCommon.def.CODE_OK;
            } else {
                let masterCat = client.member.category
                if(args.masterApp !== undefined && args.masterApp.length > 0)
                    masterCat = args.masterApp;

                let i = 0;
                let master = null;
                while (i < client.member.masters.length) {
                    master = client.member.masters[i];
                    if(args.masterId.length < 1 && master.cat === masterCat){
                        client.member.masters.splice(i, 1);
                    }
                    else if (master.id === args.masterId && master.cat === masterCat) {
                        client.member.masters.splice(i, 1);
                        break;
                    } else i++;
                }
                result = mCommon.def.STATUS_SUCCESS;
                code = mCommon.def.CODE_OK;
            }
        }

        let resArgs = {result:result, code:code};
        
        let objPack = mCommon.makePack(mCommon.pk.resetMasterResponse, resArgs);
        let sendMsg = JSON.stringify(objPack);

        this.safeSend(client, sendMsg);
    }

    async onMessageRequest(client, pack){
        let args = pack.args;
        
        if(client.isLogin && args !== undefined){
            
            let objPack = mCommon.makePack(mCommon.pk.onMessageResponse, args);
            let sendMsg = JSON.stringify(objPack);
            this.sendMsgToSlave(objPack.id, sendMsg, client.member.category, client.member.mb_uid, true);

            if(mCommon.def.SAVE_PACK){

                objPack = {type:mCommon.pk.onMessageAck};

                if(pack.id === undefined)
                    return;

                objPack.resId = pack.id;
                sendMsg = JSON.stringify(objPack);
                this.safeSend(client, sendMsg);
            }
                
        }
    }

    async onMessageAck(client, pack){
        
        if(pack.resId !== undefined){
            this.popPackMap(client, pack.resId);
        }
        
    }

    isExistId(category, sess_id, uid){
        var clients = this.server.clients;

        for(let client of clients){
            if(client.readyState !== WebSocket.OPEN)
                continue;
                
            if(! client.isLogin)
                continue;
            
            // mCommon.log(`<isExistId> (${client.session}) ${client.member.category}, ${client.member.mb_uid}, state = ${client.readyState}`);

            if(client.member.category === category && client.member.sess_id === sess_id && client.member.mb_uid === uid ){
                return true;
            }
        }
        return false;
    }

    getExistMember(category, uid){
        var clients = this.server.clients;

        let member = null;
        for(let client of clients){
            if(client.readyState !== WebSocket.OPEN)
                continue;
                
            if(! client.isLogin)
                continue;
            
            // mCommon.log(`<getExistMember> (${client.session}) ${client.member.category}, ${client.member.mb_uid}, state=${client.readyState} check=${category}, ${uid}`);

            if(client.member.category == category && client.member.mb_uid === uid ){
                member = client.member;
                // mCommon.log(`<getExistMember> 2 (${client.session}) ${client.member.category}, ${client.member.mb_uid}, state=${client.readyState} check=${category}, ${uid}`);
                break;
            }
        }
        return member;
    }
}