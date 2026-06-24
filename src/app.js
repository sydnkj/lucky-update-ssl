"use strict";
const axios = require("axios");
const dotenv = require("dotenv");
const fs = require("node:fs");
const path = require("node:path");
// 读取变量
dotenv.config({debug: false, quiet: true });
// 变量检测
const { LUCKY_API_HOST, LUCKY_OPEN_TOKEN, DOWNLOAD_DOMAIN } = process.env || null;
if (!LUCKY_API_HOST) { throw new Error("未配置LUCKY_API_HOST变量"); }
if (!LUCKY_OPEN_TOKEN) { throw new Error("未配置LUCKY_OPEN_TOKEN变量"); }
if (!DOWNLOAD_DOMAIN) { throw new Error("未配置DOWNLOAD_DOMAIN变量"); }
// 获取证书列表
axios.get(`${LUCKY_API_HOST}/ssl`, {
    headers: {
        openToken: LUCKY_OPEN_TOKEN
    }
})
.then(resp => {
    let ssl = null;
    ssl = resp.data.list.find(item => item.Remark === DOWNLOAD_DOMAIN);
    if (!ssl) { throw new Error("获取SSL证书列表失败"); }
    const id = ssl.Key;
    // 下载
    return axios.get(`${LUCKY_API_HOST}/ssl/${id}`, {
        headers: {
            openToken: LUCKY_OPEN_TOKEN,
        },
    })
}).then(resp => {
    const key = Buffer.from(resp.data.info.KeyBase64, "base64").toString("utf-8");
    const cert = Buffer.from(resp.data.info.CertBase64, "base64").toString("utf-8");
    // 保存
    const savePath = process.env.SSL_SAVE_PATH || null;
    if (!savePath) { throw new Error("未配置证书链保存路径"); } 
    fs.mkdirSync(path.resolve(savePath), { recursive: true });
    fs.writeFileSync(path.resolve(savePath, DOWNLOAD_DOMAIN.replace(/\*/g,"_") + ".key"), key);
    fs.writeFileSync(path.resolve(savePath, DOWNLOAD_DOMAIN.replace(/\*/g,"_") + ".pem"), cert);
    console.log("证书下载成功！");
}).catch(err => {
    console.error(err);
    process.exit(-1);
})