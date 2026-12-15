const readline = require("node:readline/promises");

const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout
});

const { Client } = require('whatsapp-web.js');
const qrcode = require('qrcode-terminal');

const client = new Client();

client.on('ready', () => {
    console.log('Client is ready!');
});

client.on('qr', qr => {
    qrcode.generate(qr, {small: true});
});


client.on('ready', async () => {
    let name = await rl.question("Enter name: ");
    let age = Number(await rl.question("Enter age: "));

    console.log(name, age);

    rl.close();
});

client.initialize();