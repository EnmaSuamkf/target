const net = require('node:net')
net.Server.prototype.listen = function () {
  throw Error('QA clients cannot start listeners')
}
const connect = net.Socket.prototype.connect
net.Socket.prototype.connect = function (...args) {
  const values = Array.isArray(args[0]) ? args[0] : args
  const options = typeof values[0] === 'object' ? values[0] : {port:values[0],host:values[1]}
  if (options.path || options.host !== '127.0.0.1' || Number(options.port) !== 8993) {
    throw Error('Unexpected QA client destination')
  }
  return connect.apply(this,args)
}
