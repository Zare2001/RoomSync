# Made by others

The app on the iPhone holds two parts that are not RoomSync's own. Both are free to use under the MIT licence below.

| Part | What for | From | Copyright |
| --- | --- | --- | --- |
| nodejs-mobile 18.20.4 (`NodeMobile.framework`) | runs the RoomSync server on the iPhone | [github.com/nodejs-mobile/nodejs-mobile](https://github.com/nodejs-mobile/nodejs-mobile) | Node.js contributors; Joyent, Inc. and other Node contributors; changes for phones: Janea Systems, Inc. and contributors |
| ws 8 (`Server/node_modules/ws`) | the live connection to every device | [github.com/websockets/ws](https://github.com/websockets/ws) | 2011 Einar Otto Stangvik; 2013 Arnout Kazemier and contributors; 2016 Luigi Pinca and contributors |

nodejs-mobile itself contains other open source work, such as V8 (BSD), OpenSSL (Apache 2.0), libuv, c-ares, llhttp, nghttp2, brotli (MIT) and zlib. All those licences are in [its LICENSE file](https://github.com/nodejs-mobile/nodejs-mobile/blob/v18.20.4/LICENSE). The download does not include that file, so add it if you ever give the built app to somebody else.

The RoomSync folder does not contain nodejs-mobile: the installer gets it from GitHub and checks it (SHA-256 `8c5ca3a0d1e38de7f182a5642593e82593b820efd375a14b3ecafc4bcfee620e`).

## MIT licence

Permission is hereby granted, free of charge, to any person obtaining a copy of
this software and associated documentation files (the "Software"), to deal in
the Software without restriction, including without limitation the rights to
use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of
the Software, and to permit persons to whom the Software is furnished to do so,
subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS
FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR
COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER
IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN
CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
