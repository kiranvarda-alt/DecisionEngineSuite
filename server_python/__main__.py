import os

import uvicorn

uvicorn.run("server_python.main:app", host="0.0.0.0", port=int(os.environ.get("API_PORT", "3001")))
