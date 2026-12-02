module.exports = {
  '/api/cp': {
    target: 'http://127.0.0.1:3001',
    changeOrigin: true,
  },
  '/api/metro': {
    target: 'http://127.0.0.1:3002',
    changeOrigin: true,
  },
};
