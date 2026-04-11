from fastapi import FastAPI

app = FastAPI(title="autothrifter")


@app.get("/")
def read_root():
    return {"status": "ok"}
