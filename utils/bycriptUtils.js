const bcrypt = require("bcrypt")


async function bcryptHash(plainText, saltRound) {
    return await bcrypt.hash(plainText, saltRound)
}


async function bcryptCOMPARE(plainText, hash) {
    return await bcrypt.compare(plainText, hash)
}



module.exports = { bcryptHash, bcryptCOMPARE };

