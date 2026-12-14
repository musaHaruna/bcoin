'use strict';

// Explicit scope: never forward arbitrary RPC names, wallet or signing methods.
const groups = {
  Blockchain: `getblockchaininfo getbestblockhash getblockcount getblock
    getblockbyheight getblockhash getblockheader getblockfilter getchaintips
    getdifficulty gettxout gettxoutsetinfo pruneblockchain verifychain
    invalidateblock reconsiderblock submitblock verifyblock`,
  Mempool: `getmempoolancestors getmempooldescendants getmempoolentry
    getmempoolinfo getrawmempool prioritisetransaction`,
  Network: `getconnectioncount ping getpeerinfo addnode disconnectnode
    getaddednodeinfo getnettotals getnetworkinfo setban listbanned clearbanned
    getnodeaddresses`,
  Transactions: `getrawtransaction decoderawtransaction decodescript
    sendrawtransaction gettxoutproof verifytxoutproof`,
  Statistics: `getnetworkhashps getmininginfo estimatefee estimatepriority
    estimatesmartfee estimatesmartpriority`
};
const writes = new Set(`pruneblockchain invalidateblock reconsiderblock
  submitblock prioritisetransaction ping addnode disconnectnode setban
  clearbanned sendrawtransaction`.split(/\s+/));
const unavailable = {
  pruneblockchain: 'Kernel chain mirroring does not support pruning.',
  invalidateblock: 'Kernel chainstate does not support reset or replay.',
  reconsiderblock: 'Bcoin only clears its local invalid cache; the kernel does not expose block reconsideration.',
  verifychain: 'This bcoin RPC is a placeholder and does not verify the chain.'
};
const notes = {
  getblockchaininfo: 'Headers equals locally validated blocks in this implementation. Progress is bcoin’s estimate, not the percentage of network blocks downloaded.',
  gettxoutsetinfo: 'Bcoin reports mirrored UTXO totals; serialized size and hash fields are placeholders.',
  getnettotals: 'Byte totals cover currently connected peers, not lifetime traffic.',
  getblockfilter: 'Requires the filter index to have reached the requested block.',
  getrawtransaction: 'Historical transactions require the transaction index to have reached their block.',
  verifyblock: 'Bcoin preflight only; not a complete kernel contextual validation. Signet authorization is not supported by this RPC.'
};
const methods = Object.entries(groups).flatMap(([group, list]) =>
  list.trim().split(/\s+/).map(name => ({
    name, group, mutating: writes.has(name),
    unavailable: unavailable[name] || null, note: notes[name] || null
  })));
module.exports = methods;
