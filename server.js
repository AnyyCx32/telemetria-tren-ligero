"use strict";
// Servicio TCP independiente. NO importa el backend ThingSpeak del TT.
const path = require("path");
const express = require("express");
const app = express();
app.disable("x-powered-by");
app.get("/", (_req, res) => res.redirect("/tcp.html"));
app.use(express.static(path.join(__dirname, "public")));
require("./tcp_v2").montar(app);
const port = Number(process.env.PORT) || 10000;
app.listen(port, "0.0.0.0", () => console.log("Servidor TCP independiente escuchando en " + port));
