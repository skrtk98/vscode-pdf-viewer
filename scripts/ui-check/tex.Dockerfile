# TeX Live environment for the SyncTeX fixtures and manual checks. See docs/synctex.md.
FROM debian:bookworm
RUN apt-get update \
  && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
    texlive-latex-base texlive-latex-recommended latexmk \
    texlive-xetex texlive-luatex texlive-lang-japanese \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /work
