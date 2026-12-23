// A page shaped like Discord's web build (rspack, read from the December 2026
// production bundle). Evaluated inside the fake page of bridge.test.mjs.
//
// What is modelled, because the store finder depends on it:
// - Several runtimes share one chunk global. Helper bundles (libdiscore-wasm-fetch,
//   fast-connect, sentry) install theirs first, the app bundle installs its own
//   last, and each wraps the previous push. A pushed chunk reaches the newest
//   runtime first and the oldest last.
// - Chunk modules are copied into every runtime's require.m. The app bundle's
//   inline modules, where every store is defined, exist only in the app
//   runtime. Not every runtime exposes require.c.
// - Factories are method shorthand keyed by a numeric id. Stores are classes
//   with `static displayName`; GuildStore defines its getters as class fields;
//   MessageActions is a plain object without a name.
//
// The module bodies are short stand-ins written in the minified style of the
// real ones, not copies. `__ran(name)` records that a factory was executed.
(() => {
  "use strict";

  const fixture = (globalThis.__rspackFixture = { ran: {}, requires: {} });
  globalThis.__ran = (name) => {
    fixture.ran[name] = (fixture.ran[name] || 0) + 1;
  };

  // The same steps as the real runtime's chunk callback:
  //   f=(e,t)=>{var[r,a,s]=t;if(r.some(e=>0!==E[e])){for(n in a)p.m[n]=a[n];
  //     if(s)var o=s(p)}for(e&&e(t);l<r.length;l++)E[r[l]]=0;return p.O(o)}
  function installRuntime(name, modules, exposeCache) {
    const installedChunks = {};
    const cache = {};
    function require(id) {
      const hit = cache[id];
      if (hit !== undefined) return hit.exports;
      const module = (cache[id] = { id, exports: {} });
      modules[id].call(module.exports, module, module.exports, require);
      return module.exports;
    }
    require.m = modules;
    if (exposeCache) require.c = cache;
    require.d = (exports, getters) => {
      for (const key in getters) {
        Object.defineProperty(exports, key, { enumerable: true, get: getters[key] });
      }
    };
    const callback = (parentPush, chunk) => {
      const [chunkIds, moreModules, runtime] = chunk;
      if (chunkIds.some((id) => installedChunks[id] !== 0)) {
        for (const id in moreModules) require.m[id] = moreModules[id];
        if (runtime) runtime(require);
      }
      if (parentPush) parentPush(chunk);
      for (const id of chunkIds) installedChunks[id] = 0;
    };
    const chunks = (globalThis.webpackChunkdiscord_app = globalThis.webpackChunkdiscord_app || []);
    chunks.forEach(callback.bind(null, 0));
    chunks.push = callback.bind(null, chunks.push.bind(chunks));
    fixture.requires[name] = require;
    return require;
  }

  // prettier-ignore
  const helperModules = () => ({
    508300(e){__ran("helper");e.exports={ready:!0}},
    973117(e,t,E){let r=E(508300);e.exports={get(e,t){return r.ready?t:null},set(e,t){},remove(e){}}},
  });

  // prettier-ignore
  const appModules = () => ({
    435558(e,t,n){"use strict";n.d(t,{A:()=>s,h:()=>r});let i=[],r={dispatch(e){return Promise.resolve()},subscribe(){},unsubscribe(){},register(){return"tok"}};class a{static getAll(){return i}constructor(e,t){this._dispatcher=e,this._dispatchToken="ID_"+(i.length+1),this._changeCallbacks=[],i.push(this)}getName(){return this.constructor.displayName}addChangeListener(e){this._changeCallbacks.push(e)}emitChange(){this._changeCallbacks.forEach(e=>e())}getDispatchToken(){return this._dispatchToken}}let s={Store:a,PersistedStore:a}},
    287809(e,t,n){"use strict";n.d(t,{default:()=>l});var i=n(435558);__ran("UserStore");let r={1:{id:"1",username:"me",globalName:"Me"},2:{id:"2",username:"ada",globalName:"Ada"}};class s extends i.A.Store{static displayName="UserStore";static LATEST_SNAPSHOT_VERSION=1;initialize(){}getUser(e){if(null!=e)return r[e]}getUsers(){return r}getCurrentUser(){return r[1]}}let l=new s(i.h,{})},
    994500(e,t,n){"use strict";n.d(t,{A:()=>l});var i=n(435558);__ran("RelationshipStore");let r={2:1};class s extends i.A.Store{static displayName="RelationshipStore";initialize(){}isFriend(e){return 1===r[e]}getFriendIDs(){return Object.keys(r)}getMutableRelationships(){return new Map(Object.entries(r))}getNickname(e){return null}}let l=new s(i.h,{})},
    290863(e,t,n){"use strict";n.d(t,{A:()=>l});var i=n(435558);__ran("PresenceStore");let r={2:"online"};class s extends i.A.Store{static displayName="PresenceStore";initialize(){}getStatus(e){let t=arguments.length>1&&void 0!==arguments[1]?arguments[1]:null,n=arguments.length>2&&void 0!==arguments[2]?arguments[2]:"offline";return r[e]??n}getActivities(e){return[]}getPrimaryActivity(e){return null}isMobileOnline(e){return!1}getClientStatus(e){return null}}let l=new s(i.h,{})},
    24898(e,t,n){"use strict";n.d(t,{Ay:()=>l});var i=n(435558);__ran("MediaEngineStore");let r=!1,a=!1;class s extends i.A.Store{static displayName="MediaEngineStore";initialize(){}isSelfMute(){return r}isSelfDeaf(){return a}isSupported(){return!0}}let l=new s(i.h,{})},
    309010(e,t,n){"use strict";let r;n.d(t,{Ay:()=>l});var i=n(435558),y=n(967198);__ran("SelectedChannelStore");let v={100:"301"};class s extends i.A.Store{static displayName="SelectedChannelStore";initialize(){}getChannelId(e){let t=!(arguments.length>1)||void 0===arguments[1]||arguments[1],n=e??y.A.getGuildId()??null;return t?v[n]??null:v[n]}getVoiceChannelId(){return r??null}getLastSelectedChannelId(e){return v[e]}}let l=new s(i.h,{})},
    912345(e,t,n){"use strict";n.d(t,{Ay:()=>l});var i=n(435558);__ran("VoiceStateStore");let r={302:{2:{userId:"2",channelId:"302",guildId:"100",mute:!1,deaf:!1,selfMute:!1,selfDeaf:!0}}};class s extends i.A.Store{static displayName="VoiceStateStore";initialize(){}getVoiceStatesForChannel(e){return r[e]??{}}getVoiceStateForUser(e){return Object.values(r).map(c=>c[e]).find(Boolean)??null}getAllVoiceStates(){return r}}let l=new s(i.h,{})},
    967198(e,t,n){"use strict";n.d(t,{A:()=>l});var i=n(435558);__ran("SelectedGuildStore");let f="100",A=null;class s extends i.A.PersistedStore{static displayName="SelectedGuildStore";static persistKey="SelectedGuildStore";initialize(e){}getState(){return{selectedGuildId:f,lastSelectedGuildId:A}}getGuildId(){return f}getLastSelectedGuildId(){return A}getLastSelectedTimestamp(e){return f===e?-1:0}}let l=new s(i.h,{})},
    71393(e,t,n){"use strict";n.d(t,{A:()=>l});var i=n(435558);__ran("GuildStore");let u=e=>e;class s extends i.A.Store{static displayName="GuildStore";database={100:{id:"100",name:"Zeta Server"},200:{id:"200",name:"Alpha"}};initialize(){}getGuild=e=>{if(null!=e)return this.database[e]};getGuilds=u(()=>({...this.database}));getGuildsArray=u(()=>Object.values(this.database));getGuildCount(){return Object.keys(this.database).length}}let l=new s(i.h,{})},
    808728(e,t,n){"use strict";n.d(t,{A:()=>l});var i=n(435558);__ran("GuildChannelStore");class s extends i.A.Store{static displayName="GuildChannelStore";initialize(){}getChannels(e){return{id:e,SELECTABLE:[],VOCAL:[],count:0}}getDefaultChannel(e){return null}}let l=new s(i.h,{})},
    734057(e,t,n){"use strict";n.d(t,{A:()=>l});var i=n(435558);__ran("ChannelStore");let r={301:{id:"301",guild_id:"100",name:"general",type:0}};class s extends i.A.Store{static displayName="ChannelStore";initialize(){}getChannel(e){if(null!=e)return r[e]}getMutableGuildChannelsForGuild(e){return r}getDMFromUserId(e){return null}}let l=new s(i.h,{})},
    596344(e,t,n){"use strict";n.d(t,{A:()=>l});var i=n(435558);__ran("MessageStore");class s extends i.A.Store{static displayName="MessageStore";initialize(){}getMessages(e){return{toArray:()=>[]}}getMessage(e,t){return null}hasPresent(e){return!1}}let l=new s(i.h,{})},
    138399(e,t,n){"use strict";n.d(t,{A:()=>e$});var o=n(435558);__ran("MessageActions");let e$={receiveMessage(e,t){let n=arguments.length>2&&void 0!==arguments[2]&&arguments[2];o.h.dispatch({type:"MESSAGE_CREATE",channelId:e,message:t,optimistic:n})},async sendMessage(e,t){let n=!(arguments.length>2)||void 0===arguments[2]||arguments[2];return e$._sendMessage(e,t,{})},sendBotMessage(e,t,n,i){},async editMessage(e,t,n){let{content:r}=n;return{ok:!0,content:r}},_sendMessage(e,t,n){return Promise.resolve({ok:!0})}}},
    495867(e,t,n){"use strict";n.d(t,{A:()=>l});var a=n(435558);__ran("RTCConnectionStore");let i=null;class B extends a.A.Store{static displayName="RTCConnectionStore";initialize(){}getGuildId(){return i?.guildId}getChannelId(){return i?.channelId}getHostname(){return null!=i?i.hostname:""}}let l=new B(a.h,{})},
    453970(e,t,n){"use strict";n.d(t,{A:()=>l});var a=n(435558);__ran("otherStore");class r extends a.A.Store{static displayName="GuildOnboardingStore";getGuildId(){return null}getCurrentOnboardingStep(e){return null}}let l=new r(a.h,{})},
    894768(e,t,n){"use strict";n.d(t,{A:()=>r});__ran("presenceLookalike");class i{getStatus(e){return"offline"}getActivities(e){return[]}}let r=new i},
    55619(e,t,n){"use strict";n.d(t,{vN:()=>D});var g=n(287809),S=n(734057),y=n(967198),m=n(138399);__ran("consumer");let D=e=>{let t=g.default.getCurrentUser();g.default.getUser(e)?.isStaff(),null!=S.A.getChannel(e)&&y.A.getGuildId()===e&&m.A.sendMessage(e,{content:t.id}),m.A.editMessage(e,"1",{content:""})}},
    329563(e,t,n){"use strict";n(435558),globalThis.__rspackFixture.bootStores&&(n(287809),n(994500),n(290863),n(24898),n(309010),n(912345),n(967198),n(71393),n(808728),n(734057),n(596344),n(138399),n(495867))},
  });

  let nextChunk = 10071;
  // prettier-ignore
  fixture.pushChunk = () => {
    const id = nextChunk++;
    (globalThis.webpackChunkdiscord_app = globalThis.webpackChunkdiscord_app || []).push([[id],{[id + 500000](p){p.exports={i:"wrapper_t2U4kv",H:"lowImportance_t2U4kv"}}}]);
  };

  // A helper bundle: its own few modules, its entry run at once.
  fixture.installHelper = (name, { exposeCache = false } = {}) => {
    const require = installRuntime(name, helperModules(), exposeCache);
    require(973117);
    return require;
  };

  // The app bundle. `bootStores: false` leaves every store module unexecuted,
  // the way a store defined in a lazily required module is.
  fixture.installApp = ({ bootStores = true } = {}) => {
    fixture.bootStores = bootStores;
    const require = installRuntime("app", appModules(), true);
    require(329563);
    return require;
  };

  // Script order of the real page: chunks, the helpers in between, the app last.
  fixture.loadPage = (options) => {
    fixture.pushChunk();
    fixture.installHelper("libdiscore", { exposeCache: true });
    fixture.pushChunk();
    fixture.installHelper("fastConnect");
    fixture.installHelper("sentry");
    for (let n = 0; n < 5; n++) fixture.pushChunk();
    return fixture.installApp(options);
  };
})();
