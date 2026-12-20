FROM python:3.13-slim
WORKDIR /opt/studio
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
COPY app.py capabilities.json ./
COPY static/ ./static/
RUN mkdir /data && chown 10001:10001 /data
USER 10001:10001
CMD ["python", "app.py"]
