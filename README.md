Bot de WhatsApp que convierte fotos y videos en stickers. Corre en **Termux (Android)** y también en Windows/Linux con Node.js.

Manda el comando junto con la foto o el video, o **responde** a uno con el comando.

| Comando | Qué hace |
|---|---|
| `#s` | Foto o video → sticker (los videos duran máx. 12 s) |
| `#s "texto"` | Igual, con el texto escrito abajo |
| `#s+a` | Video con audio → sticker con sonido |
| `#s-name "paquete" "autor"` | Responde a un sticker para cambiarle el nombre del paquete y el autor |
| `#toimg` | Sticker → imagen |
| `#tomp4` | Sticker animado → video |
| `#recortar` | Video → 1:1 recortando los lados |
| `#recortar barras` | Video → 1:1 completo con barras negras |
| `#recortar blur` | Video → 1:1 completo con fondo difuminado |

Límites: 10 MB para stickers y 50 MB para `#recortar`. Procesa hasta 4 pedidos a la vez.

Instala Termux desde [F-Droid](https://f-droid.org/packages/com.termux/) y ejecuta:

```
pkg update -y && pkg install -y git
git clone https://github.com/larpskidtring/whatsapp-sticker-bot.git botstickers
cd botstickers
bash start.sh
```

La primera vez `start.sh` instala Node.js, ffmpeg y la fuente para el texto de los stickers (tarda unos minutos).

1. Cuando el bot lo pida, escribe el número con código de país y sin espacios, por ejemplo `50212345678`.
2. Te muestra un código de 8 caracteres.
3. En WhatsApp: **Dispositivos vinculados → Vincular un dispositivo → Vincular con número de teléfono** y escribe el código.

También puedes pasar el número al arrancar: `bash start.sh 50212345678`.

```
cd ~/botstickers && bash start.sh
```

La sesión queda guardada, no hay que vincular otra vez.

- **Pide vincular de nuevo o se desconecta seguido:** borra la sesión con `rm -rf auth`, quita el dispositivo viejo en *Dispositivos vinculados* y vincula otra vez.
- **El texto no aparece en el sticker:** instala la fuente con `pkg install ttf-dejavu`.
- **`ffmpeg no está instalado`:** `pkg install ffmpeg`.
- **`npm install` falla:** revisa que `git` esté instalado (`pkg install git`) y que tengas internet.
- **Android cierra Termux en segundo plano:** en los ajustes de batería de Android pon Termux en "Sin restricciones". `start.sh` ya pide el wake lock.
- **`#s+a` no suena:** el sonido depende de la versión de WhatsApp de quien lo recibe.

- La carpeta `auth/` es tu sesión de WhatsApp: **quien la tenga controla tu cuenta**. Ya está en `.gitignore`; nunca la subas ni la compartas.
- Baileys es una librería no oficial: WhatsApp puede bloquear números que usan bots. Lo más seguro es usar un número secundario.

Basado en [opgbl/BotStickers](https://github.com/opgbl/BotStickers) (licencia MIT): el envío de stickers con sonido, los filtros y los niveles de compresión parten de su código.
