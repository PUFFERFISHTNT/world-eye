process.send({ ready: true })
process.once('disconnect', () => process.exit(0))
setInterval(() => {}, 1000)
