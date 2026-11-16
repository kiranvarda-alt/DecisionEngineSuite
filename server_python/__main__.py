import os

import uvicorn

uvicorn.run("server_python.main:app", host="127.0.0.1", port=int(os.environ.get("PYTHON_API_PORT", "3002")))
