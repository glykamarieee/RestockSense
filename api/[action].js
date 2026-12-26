const { handleApi, sendJson } = require('../lib/api');

module.exports = async (req, res) => {
  const action = new URL(req.url, 'http://localhost').pathname.split('/').filter(Boolean).pop();
  if (!(await handleApi(action, req, res))) sendJson(res, 404, { success: false, message: 'Not found' });
};
